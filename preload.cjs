const { contextBridge, ipcRenderer } = require('electron');

const IN = ['state', 'listen', 'stop-listening', 'play', 'hush', 'caption', 'activity', 'engine', 'info', 'chime', 'tasks', 'barge', 'look', 'take-over', 'media-job'];
const OUT = ['utterance', 'silence', 'played', 'audio', 'barge-utterance', 'barge-voice', 'media-done'];

contextBridge.exposeInMainWorld('jarvis', {
  on: (channel, fn) => { if (IN.includes(channel)) ipcRenderer.on(channel, (_e, ...args) => fn(...args)); },
  send: (channel, ...args) => { if (OUT.includes(channel)) ipcRenderer.send(channel, ...args); },
});
