let count = 0;
document.getElementById('btn').addEventListener('click', () => { document.getElementById('count').textContent = ++count; });
window.readState = () => ({ count, text: document.getElementById('box').value, scroll: document.getElementById('scroller').scrollTop });
window.rectOf = (id) => { const r = document.getElementById(id).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; };
window.resetState = () => { count = 0; document.getElementById('count').textContent = 0; document.getElementById('box').value = ''; document.getElementById('scroller').scrollTop = 0; document.activeElement.blur(); };
