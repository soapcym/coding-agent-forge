"use strict";

const { contextBridge, ipcRenderer } = require("electron");

const invoke = (channel) => (command) =>
  ipcRenderer.invoke(channel, command);

contextBridge.exposeInMainWorld(
  "studyAIDesktop",
  Object.freeze({
    approval: invoke("studyai:desktop:approval"),
    contextResume: invoke("studyai:desktop:context-resume"),
    core: invoke("studyai:desktop:core"),
    inspector: invoke("studyai:desktop:inspector"),
    replay: invoke("studyai:desktop:checkpoint-replay"),
  }),
);
