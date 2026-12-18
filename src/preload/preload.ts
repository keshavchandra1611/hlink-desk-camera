// Bridge between the page and the main process: the page gets window.radio and nothing else.
import { contextBridge, ipcRenderer } from "electron";
import type { RadioApi, State } from "../shared/types";

const api: RadioApi = {
  ask: (from, to) => ipcRenderer.invoke("ask", from, to),
  getState: () => ipcRenderer.invoke("getState"),
  stop: () => ipcRenderer.invoke("stop"),
  reset: () => ipcRenderer.invoke("reset"),
  onState: listener => { ipcRenderer.on("state", (_e, state: State) => listener(state)); },
};
contextBridge.exposeInMainWorld("radio", api);
