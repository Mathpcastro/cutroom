import { app, BrowserWindow, dialog, shell } from "electron";
// electron-updater é CommonJS: no bundle ESM do processo principal só o export padrão existe.
import electronUpdater from "electron-updater";

export interface UpdateClient {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  on(
    event: "update-available",
    listener: (info: { version: string }) => void,
  ): this;
  on(event: "update-downloaded", listener: () => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void;
}

export interface UpdateDialogs {
  offer(version: string): Promise<number>;
  ready(): Promise<number>;
  downloadFailed(message: string): Promise<void>;
}

export interface UpdateControllerOptions {
  client: UpdateClient;
  dialogs: UpdateDialogs;
  isPackaged: boolean;
  platform: NodeJS.Platform;
  isWindowAlive(): boolean;
  logger: Pick<Console, "error">;
}

export class UpdateController {
  private offered = false;
  private downloading = false;
  private downloaded = false;

  constructor(private readonly options: UpdateControllerOptions) {}

  start(): void {
    const { client, isPackaged, platform } = this.options;
    if (!isPackaged || platform !== "win32") return;

    client.autoDownload = false;
    client.autoInstallOnAppQuit = true;
    client.on("update-available", (info) => {
      void this.offer(info.version).catch((error) =>
        this.log("Falha ao oferecer atualização do Videosell:", error),
      );
    });
    client.on("update-downloaded", () => {
      void this.ready().catch((error) =>
        this.log("Falha ao concluir atualização do Videosell:", error),
      );
    });
    client.on("error", (error) =>
      this.log("Falha no atualizador do Videosell:", error),
    );
    void client
      .checkForUpdates()
      .catch((error) =>
        this.log("Falha ao verificar atualizações do Videosell:", error),
      );
  }

  private async offer(version: string): Promise<void> {
    if (
      this.offered ||
      this.downloading ||
      this.downloaded ||
      !this.options.isWindowAlive()
    )
      return;

    this.offered = true;
    const response = await this.options.dialogs.offer(version);
    if (response !== 0 || !this.options.isWindowAlive()) return;

    this.downloading = true;
    try {
      await this.options.client.downloadUpdate();
    } catch (error) {
      this.downloading = false;
      this.log("Falha ao baixar atualização do Videosell:", error);
      if (this.options.isWindowAlive()) {
        await this.options.dialogs.downloadFailed(errorMessage(error));
      }
    }
  }

  private async ready(): Promise<void> {
    if (this.downloaded || !this.options.isWindowAlive()) return;
    this.downloaded = true;
    const response = await this.options.dialogs.ready();
    if (response === 0 && this.options.isWindowAlive()) {
      this.options.client.quitAndInstall(true, true);
    }
  }

  private log(message: string, error: unknown): void {
    this.options.logger.error(message, error);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function startWindowsAutoUpdate(window: BrowserWindow): void {
  const isWindowAlive = () => !window.isDestroyed();
  const dialogs: UpdateDialogs = {
    async offer(version) {
      const { response } = await dialog.showMessageBox(window, {
        type: "info",
        buttons: ["Baixar agora", "Depois"],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
        title: "Atualização disponível",
        message: `O Videosell ${version} está disponível.`,
        detail: "Deseja baixar a atualização em segundo plano?",
      });
      return response;
    },
    async ready() {
      const { response } = await dialog.showMessageBox(window, {
        type: "info",
        buttons: ["Reiniciar agora", "Ao fechar"],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
        title: "Atualização pronta",
        message: "A nova versão do Videosell foi baixada.",
        detail: "Reinicie agora para instalar ou instale ao fechar o app.",
      });
      return response;
    },
    async downloadFailed(message) {
      await dialog.showMessageBox(window, {
        type: "error",
        buttons: ["OK"],
        defaultId: 0,
        noLink: true,
        title: "Falha na atualização",
        message: "Não foi possível baixar a atualização do Videosell.",
        detail: `${message}\n\nVocê pode continuar usando o editor e tentar novamente na próxima abertura.`,
      });
    },
  };

  new UpdateController({
    client: electronUpdater.autoUpdater,
    dialogs,
    isPackaged: app.isPackaged,
    platform: process.platform,
    isWindowAlive,
    logger: console,
  }).start();
}

// Mac: o app não tem a assinatura da Apple, então não pode se trocar sozinho. Quando há versão nova,
// mostramos um aviso com um botão que baixa o .dmg certo; a pessoa instala por cima.
const RELEASES = "https://github.com/Mathpcastro/videosell-release/releases";

export function isNewerVersion(latest: string, current: string): boolean {
  const parts = (v: string) => v.replace(/^v/i, "").split("-")[0].split(".").map((n) => Number(n) || 0);
  const [a, b] = [parts(latest), parts(current)];
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
}

export function macDownloadUrl(version: string, arch: string): string {
  const a = arch === "arm64" ? "arm64" : "x64";
  return `${RELEASES}/download/v${version}/CutRoom-${version}-mac-${a}.dmg`;
}

export interface MacUpdateOptions {
  isPackaged: boolean;
  platform: NodeJS.Platform;
  arch: string;
  currentVersion: string;
  fetchLatestTag(): Promise<string | null>;
  offer(version: string): Promise<number>;
  openExternal(url: string): Promise<void>;
  logger: Pick<Console, "error">;
}

export async function checkMacUpdate(o: MacUpdateOptions): Promise<void> {
  if (!o.isPackaged || o.platform !== "darwin") return;
  try {
    const tag = await o.fetchLatestTag();
    if (!tag) return;
    const version = tag.replace(/^v/i, "");
    if (!isNewerVersion(version, o.currentVersion)) return;
    if ((await o.offer(version)) !== 0) return;
    await o.openExternal(macDownloadUrl(version, o.arch));
  } catch (error) {
    o.logger.error("Falha ao verificar atualizações do Videosell no Mac:", error);
  }
}

async function latestTagFromRedirect(): Promise<string | null> {
  // O redirecionamento de /releases/latest diz a tag mais nova sem gastar o limite da API do GitHub.
  const res = await fetch(`${RELEASES}/latest`, { redirect: "manual" });
  const match = /\/releases\/tag\/([^/?#]+)$/.exec(res.headers.get("location") ?? "");
  return match ? decodeURIComponent(match[1]) : null;
}

export function startMacUpdateNotice(window: BrowserWindow): void {
  void checkMacUpdate({
    isPackaged: app.isPackaged,
    platform: process.platform,
    arch: process.arch,
    currentVersion: app.getVersion(),
    fetchLatestTag: latestTagFromRedirect,
    async offer(version) {
      if (window.isDestroyed()) return 1;
      const { response } = await dialog.showMessageBox(window, {
        type: "info",
        buttons: ["Baixar agora", "Depois"],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
        title: "Atualização disponível",
        message: `O Videosell ${version} está disponível.`,
        detail:
          "No Mac, a atualização é instalada por você: clique em Baixar agora, abra o arquivo baixado e arraste o Videosell para Aplicativos, substituindo o atual. Seus vídeos e ajustes continuam. Se o Mac bloquear a abertura, use o mesmo passo da primeira instalação.",
      });
      return response;
    },
    openExternal: (url) => shell.openExternal(url),
    logger: console,
  });
}
