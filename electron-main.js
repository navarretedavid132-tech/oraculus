const net = require("node:net");
const path = require("node:path");
const { app, BrowserWindow } = require("electron");

function availablePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(error => error ? reject(error) : resolve(port));
    });
  });
}

let appServer;
let appPort;

function createWindow() {
  const win = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 380,
    minHeight: 600,
    backgroundColor: "#0a111c",
    title: "ORACULUS",
    autoHideMenuBar: true,
    webPreferences: { nodeIntegration: false, contextIsolation: true }
  });
  win.loadURL(`http://127.0.0.1:${appPort}`);
}

app.whenReady().then(async () => {
  process.env.ORACULUS_DATA_DIR = path.join(app.getPath("userData"), "learning");
  appPort = await availablePort();
  process.env.PORT = String(appPort);
  ({ server: appServer } = require("./server.js"));
  appServer.once("listening", createWindow);

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}).catch(error => {
  console.error("No se pudo iniciar ORACULUS:", error);
  app.quit();
});

app.on("window-all-closed", () => {
  if (appServer) appServer.close();
  if (process.platform !== "darwin") app.quit();
});
