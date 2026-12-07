'use strict'

/**
 * Dedicated preload for the carousel strip window. Deliberately separate from
 * deck-preload.js — the carousel has no business running annotation or Marp
 * sync logic.
 */

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('carousel', {
  /** @returns {Promise<{count:number, urls:string[], ready:boolean}>} */
  getThumbnails: () => ipcRenderer.invoke('carousel:get-thumbnails'),

  /** @returns {Promise<number>} */
  getCurrentIndex: () => ipcRenderer.invoke('carousel:get-current-index'),

  onThumbnails: (cb) => {
    ipcRenderer.on('carousel:thumbnails', (_e, state) => cb(state))
  },

  onCurrentIndex: (cb) => {
    ipcRenderer.on('carousel:current-index', (_e, index) => cb(index))
  },

  jumpTo: (index) => ipcRenderer.send('carousel:jump', index),
})
