'use strict'

/**
 * Dedicated preload for the "Export Handout PDF" picker window. Separate from
 * deck-preload.js on purpose — this window never touches a live Marp
 * document, annotation, or sync state; it only shows pre-rendered slide
 * images and asks main to build a PDF from a list of selected indices.
 */

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('handout', {
  /** @returns {Promise<{deckName:string, urls:string[]}>} */
  getSlides: () => ipcRenderer.invoke('handout:get-slides'),

  /** @returns {Promise<{ok:boolean, path?:string, canceled?:boolean, error?:string}>} */
  exportPdf: (indices) => ipcRenderer.invoke('handout:export', indices),

  onProgress: (cb) => {
    ipcRenderer.on('handout:progress', (_e, state) => cb(state))
  },

  /** @returns {Promise<number[]>} 0-based slide indices actually shown on the
   * audience screen this run, ascending. */
  getPresented: () => ipcRenderer.invoke('handout:get-presented'),

  /** Fires with the same shape whenever the live presentation shows a slide
   * this window didn't already know about. */
  onPresented: (cb) => {
    ipcRenderer.on('handout:presented', (_e, indices) => cb(indices))
  },
})
