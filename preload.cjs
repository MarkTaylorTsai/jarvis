const { contextBridge, ipcRenderer } = require('electron');

const IN = ['state', 'listen', 'stop-listening', 'play', 'hush', 'caption', 'activity', 'engine', 'info', 'chime', 'tasks'];
const OUT = ['utterance', 'silence', 'played', 'audio'];

contextBridge.exposeInMainWorld('jarvis', {
  on: (channel, fn) => { if (IN.includes(channel)) ipcRenderer.on(channel, (_e, ...args) => fn(...args)); },
  send: (channel, ...args) => { if (OUT.includes(channel)) ipcRenderer.send(channel, ...args); },
});
