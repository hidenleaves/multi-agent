const {contextBridge,ipcRenderer}=require('electron');

// Expose only a notification. Messages still use the existing scoped API.
contextBridge.exposeInMainWorld('paperDesk',{
  onChange(callback){
    ipcRenderer.on('inbox-changed',()=>callback());
  }
});
