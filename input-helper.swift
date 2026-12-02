// Jarvis 的滑鼠鍵盤小幫手（macOS）：從標準輸入一行一個指令，做完回一行 OK／ERR。跟 input-helper.ps1 同一套指令。
// 只用 macOS 內建的 CoreGraphics，不需要另外安裝東西。座標是螢幕上的「點」（左上角是原點）。
// 每個欄位都轉成數字或查表後才使用，不會把收到的文字當成指令執行。
// 需要「輔助使用」權限（系統設定 → 隱私權與安全性 → 輔助使用）；沒有的話回 ERR NOACCESS。
import ApplicationServices
import CoreGraphics
import Foundation

struct Fail: Error { let why: String }

let source = CGEventSource(stateID: .hidSystemState)
let tap = CGEventTapLocation.cghidEventTap
func pause(_ ms: UInt32) { usleep(ms * 1000) }

func number(_ a: [Substring], _ i: Int) throws -> Double {
  guard i < a.count, let v = Double(a[i]), v.isFinite, abs(v) < 1_000_000 else { throw Fail(why: "bad number") }
  return v
}
func point(_ a: [Substring], _ i: Int) throws -> CGPoint { CGPoint(x: try number(a, i), y: try number(a, i + 1)) }

// 沒有輔助使用權限時，系統會默默把送出去的事件丟掉，所以先問清楚。第一次會請系統跳出授權視窗。
var asked = false
func needAccess() throws {
  if AXIsProcessTrusted() { return }
  if !asked {
    asked = true
    _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
  }
  throw Fail(why: "NOACCESS")
}

func mouse(_ type: CGEventType, _ p: CGPoint, _ button: CGMouseButton = .left, clicks: Int64 = 1) {
  guard let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: p, mouseButton: button) else { return }
  e.setIntegerValueField(.mouseEventClickState, value: clicks)
  e.post(tap: tap)
}

let BUTTONS: [String: (CGEventType, CGEventType, CGMouseButton)] = [
  "left": (.leftMouseDown, .leftMouseUp, .left),
  "right": (.rightMouseDown, .rightMouseUp, .right),
  "middle": (.otherMouseDown, .otherMouseUp, .center),
]

// 修飾鍵（左右兩邊的 command、shift、option、control，還有 fn）
let MODIFIERS: [CGKeyCode: CGEventFlags] = [
  55: .maskCommand, 54: .maskCommand, 56: .maskShift, 60: .maskShift,
  58: .maskAlternate, 61: .maskAlternate, 59: .maskControl, 62: .maskControl, 63: .maskSecondaryFn,
]
// 真的鍵盤按這些鍵時會帶的旗標，照樣帶上，程式才認得
func extraFlags(_ code: CGKeyCode) -> CGEventFlags {
  if (123...126).contains(code) { return [.maskNumericPad, .maskSecondaryFn] }                      // 方向鍵
  if [96, 97, 98, 99, 100, 101, 103, 109, 111, 118, 120, 122, 115, 116, 117, 119, 121].contains(code) { return .maskSecondaryFn }   // F1–F12、home、end、page up／down、往前刪
  return []
}
func key(_ code: CGKeyCode, _ down: Bool, _ flags: CGEventFlags) {
  guard let e = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { return }
  e.flags = flags
  e.post(tap: tap)
}

// 組合鍵：修飾鍵先按下，一般鍵帶著修飾鍵的旗標按下去，最後照相反順序放開。
func pressKeys(_ codes: [CGKeyCode]) {
  var flags: CGEventFlags = []
  var held: [(CGKeyCode, CGEventFlags)] = []
  for c in codes {
    if let m = MODIFIERS[c] { flags.insert(m); key(c, true, flags); held.append((c, flags)) }
    else { let f = flags.union(extraFlags(c)); key(c, true, f); held.append((c, f)) }
    pause(20)
  }
  for (c, f) in held.reversed() {
    if let m = MODIFIERS[c] { flags.remove(m); key(c, false, flags) } else { key(c, false, f) }
    pause(20)
  }
}

// 直接把文字當成鍵盤輸入送出去（Unicode），不經過剪貼簿。
func typeText(_ text: String) {
  for scalar in text.unicodeScalars {
    switch scalar {
    case "\r": continue
    case "\n": key(36, true, []); key(36, false, [])
    case "\t": key(48, true, []); key(48, false, [])
    default:
      let units = Array(String(scalar).utf16)
      for down in [true, false] {
        guard let e = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else { continue }
        e.flags = []
        e.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
        e.post(tap: tap)
      }
    }
    usleep(4000)
  }
}

func run(_ a: [Substring]) throws -> String {
  switch a.first ?? "" {
  case "pos":
    let p = CGEvent(source: nil)?.location ?? .zero
    return "OK \(Int(p.x.rounded())) \(Int(p.y.rounded()))"
  case "access":                                    // 只問有沒有權限，不跳視窗
    return AXIsProcessTrusted() ? "OK yes" : "OK no"
  case "move":
    try needAccess()
    mouse(.mouseMoved, try point(a, 1))
  case "click":
    guard a.count > 3, let b = BUTTONS[String(a[3])] else { throw Fail(why: "unknown button") }
    let p = try point(a, 1)
    let n = max(1, min(Int(try number(a, 4)), 3))
    try needAccess()
    mouse(.mouseMoved, p)
    pause(80)
    for i in 1...n {
      mouse(b.0, p, b.2, clicks: Int64(i))
      pause(30)
      mouse(b.1, p, b.2, clicks: Int64(i))
      pause(70)
    }
  case "drag":
    let from = try point(a, 1), to = try point(a, 3)
    try needAccess()
    mouse(.mouseMoved, from)
    pause(80)
    mouse(.leftMouseDown, from)
    defer { mouse(.leftMouseUp, to) }
    for i in 1...15 {
      let t = CGFloat(i) / 15
      mouse(.leftMouseDragged, CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t))
      pause(15)
    }
    pause(60)
  case "scroll":
    let p = try point(a, 1)
    let n = max(-20, min(Int32(try number(a, 3)), 20))
    try needAccess()
    mouse(.mouseMoved, p)
    pause(60)
    CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 1, wheel1: n * 3, wheel2: 0, wheel3: 0)?.post(tap: tap)   // 正的往上，一格三行，跟 Windows 一樣
  case "key":
    guard a.count > 1 else { throw Fail(why: "no keys") }
    let codes = try a[1].split(separator: "+").map { s -> CGKeyCode in
      guard let v = UInt16(s), v < 128 else { throw Fail(why: "bad key") }
      return v
    }
    guard !codes.isEmpty, codes.count <= 5 else { throw Fail(why: "bad key") }
    try needAccess()
    pressKeys(codes)
  case "text":
    // 文字用 base64（UTF-16LE）傳進來，不會被空白或換行切斷
    guard a.count > 1, let data = Data(base64Encoded: String(a[1])), let s = String(data: data, encoding: .utf16LittleEndian) else { throw Fail(why: "bad text") }
    try needAccess()
    typeText(s)
  default:
    throw Fail(why: "unknown command")
  }
  return "OK"
}

func say(_ s: String) { print(s); fflush(stdout) }

say("READY")
while let line = readLine() {
  let a = line.trimmingCharacters(in: .whitespaces).split(separator: " ")
  do { say(try run(a)) }
  catch let e as Fail { say("ERR " + e.why) }
  catch { say("ERR failed") }
}
