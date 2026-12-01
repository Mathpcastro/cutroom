import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { AVATAR_BASES, FACIAL_HAIR, HAIR_STYLES, HATS, OUTFITS, composeAvatar, type FacialHair, type HairStyle, type Hat, type Outfit } from "../src/shared/avatar-compose";
import { BRAND_KINDS, BrandProofStore } from "./core/brand-proofs";
import { SeriesStore } from "./core/series";
import { ChannelStore } from "./core/channel/channel-store";
import { JobRunner } from "./core/channel/jobs";
import { createChannelToolDispatcher, isChannelTool } from "./core/channel/channel-tools";
import { scribeTranscriber } from "./core/channel/aligner";
import { elevenLabsSpeaker } from "./core/channel/narration";
import { durationOf as channelDuration } from "./core/channel/ffmpeg";
import { fishSpeech, openAiSpeech } from "./core/voice";
import { MAX_ON_SCENE, MAX_WORDS, NARRATOR, STORY_MOODS, spokenLines, toEngineText, validateScript, type Episode, type Series } from "../src/shared/story";
import { BASE_AVATARS, storyFilmHtml, type CastAvatar } from "../src/shared/story-html";
import { adaptEffects, cleanShotPlan, shotFilmHtml, type ShotPlan } from "../src/shared/shots";
import { readCreationPilot, writeCreationPilot } from "./core/creation-pilot";
import { readProductPage } from "./core/product-page";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeTheme,
  Notification,
  protocol,
  safeStorage,
  shell,
} from "electron";
import { randomUUID } from "node:crypto";
import { createReadStream, mkdirSync } from "node:fs";
import {
  access,
  copyFile,
  mkdir,
  readFile,
  readdir,
  realpath,
  stat,
  writeFile,
  rename,
} from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { z } from "zod";
import type {
  AppSnapshot,
  ChatMessage,
  EditCommand,
  Job,
  Project,
  AgentActivity,
} from "../src/shared/types";
import {
  createProject,
  validateProject,
  applyCommand,
  projectDuration,
} from "./core/project";
import {
  probeMedia,
  detectSilences,
  exportProject,
  ffmpegPath,
} from "./core/media";
import { PackageManager } from "./core/packages";
import { CodexClient, toolActivityLabel } from "./core/codex";
import type { AgentClient } from "./core/agent";
import { ApiAgentClient } from "./core/api-agent";
import { ClaudeAgentClient } from "./core/claude-agent";
import { DesktopMcpServer } from "./core/desktop-mcp";
import { AGENT_PROVIDERS } from "../src/shared/providers";
import { runProcess } from "./core/process";
import { motionCacheKey, motionDocument } from "./core/motion-document";
import { renderMotions } from "./core/motion-render";
import {
  chatCommandRequest,
  resolveChatCommand,
  applyNativeChatCommand,
} from "./core/chat-commands";
import { startMacUpdateNotice, startWindowsAutoUpdate } from "./core/updater";
import { SecretStore } from "./core/secrets";
import { analyzeReference, blueprintSummary, fetchReference, referenceStyle } from "./core/reference";
import {
  BrandStore,
  carrossellProfiles,
  importCarrossellBrand,
} from "./core/brand";
import { Studio, probeAudio } from "./core/studio";
import { Films } from "./core/film";
import { FilmStudio } from "./core/film-studio";
import { installSkill } from "./core/skill";
import { Publisher } from "./core/publish";
import { OsReelScheduler, resyncOsSchedule, SCHEDULE_FLAG, type ScheduledReel } from "./core/reel-schedule";
import { motionBrowser, motionPackageInfo } from "./core/motion-package";
import { createRequire } from "node:module";
import { localSpeech, localVoices } from "./core/local-voice";
import type { MotionAssets } from "./core/motion-document";
import { AvatarStore } from "./core/avatar-store";
import { AvatarService, avatarRenderJobId } from "./core/avatar-service";
import { renderAvatarRevision } from "./core/avatar-render";
import { AvatarVision } from "./core/avatar-vision";
import { createLocalAvatarStarters } from "./core/avatar-creator";
import { createAvatarToolDispatcher } from "./core/avatar-mcp";
import { isAvatarTool } from "./core/avatar-tool-defs";
import { ProfileService } from "./core/profile-service";
import { ProfileStore } from "./core/profile-store";
import { migrateUserData, rollbackMigration, type MigrationFs } from "./core/data-migration";
import {
  createProfileToolDispatcher,
  DESKTOP_MCP_PROFILE_CALLER,
  isProfileTool,
} from "./core/profile-tool-defs";

const here = dirname(fileURLToPath(import.meta.url));
const migrationFs = nodeFs as unknown as MigrationFs;
const appDataDir = app.getPath("appData");
const oldUserDataDir = join(appDataDir, "CutRoom");
/**
 * Fixed on purpose: Electron names userData after package.json "name" ("cutroom"), and on Windows
 * %APPDATA%\cutroom is the same folder as %APPDATA%\CutRoom — the migration saw "same-path" and
 * did nothing (0.9.6-teste.1). The new home is always <appData>/Videosell.
 */
const newUserDataDir = join(appDataDir, "Videosell");
if (process.argv.includes("--desfazer-migracao") && !process.env.CUTROOM_USER_DATA) {
  try {
    const kept = rollbackMigration({
      fs: migrationFs,
      path: nodePath,
      oldDir: oldUserDataDir,
      newDir: newUserDataDir,
    });
    console.info(`Migração desfeita; dados Videosell preservados em ${kept}.`);
  } catch (error) {
    console.error("Não foi possível desfazer a migração:", (error as Error).message);
  }
  app.exit(0);
  process.exit(0);
}
if (process.env.CUTROOM_USER_DATA) {
  const profile = resolve(process.env.CUTROOM_USER_DATA);
  mkdirSync(profile, { recursive: true });
  app.setPath("userData", profile);
} else {
  const migration = migrateUserData({
    fs: migrationFs,
    path: nodePath,
    appDataDir,
    oldDir: oldUserDataDir,
    newDir: newUserDataDir,
    appVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    allowDev: process.env.VIDEOSELL_MIGRATION_DEV === "1",
  });
  // done / fresh / kept-new use the Videosell folder; in-place / failed fall back to the intact CutRoom one.
  // Skipped (dev without VIDEOSELL_MIGRATION_DEV) keeps Electron's default.
  if (migration.userDataPath) app.setPath("userData", migration.userDataPath);
  else if (migration.status !== "skipped") app.setPath("userData", newUserDataDir);
  if (migration.status === "lock-busy") {
    app.exit(0);
    process.exit(0);
  }
}
const resources = app.isPackaged
  ? join(process.resourcesPath, "resources")
  : resolve(here, "../resources");
protocol.registerSchemesAsPrivileged([
  {
    scheme: "cutroom-motion",
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
  {
    scheme: "cutroom",
    privileges: {
      standard: true,
      secure: true,
      stream: true,
      supportFetchAPI: true,
    },
  },
]);
let window: BrowserWindow | undefined;
let packages: PackageManager;
let codex: AgentClient | undefined;
let desktopMcp: DesktopMcpServer | undefined;
let connectionGeneration = 0;
let cacheDir: string;
const motionDocuments = new Map<string, string>();
let userDir: string;
let studio: Studio;
let filmStudio: FilmStudio;
let publisher: Publisher;
let secretStore: SecretStore;
let brandStore: BrandStore;
let profileService: ProfileService;
let avatarStore: AvatarStore;
let avatarService: AvatarService;
let dispatchAvatarTool: ReturnType<typeof createAvatarToolDispatcher>;
let dispatchProfileTool: ReturnType<typeof createProfileToolDispatcher>;
let dispatchChannelTool: ReturnType<typeof createChannelToolDispatcher>;
let channelStore: ChannelStore;
/** What the Canais screen may call directly; everything else stays with the user's agent. */
const UI_CHANNEL_TOOLS = ["format_templates", "channel_list", "channel_get", "channel_create", "channel_episode_list", "episode_status", "package_get", "backlog_get", "script_get", "research_get"] as const;
const channelIds = z.object({ profileId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), channelId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), episodeId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/) });
/** A file inside an episode folder (out/video.mp4, thumbs…), never outside it. */
async function channelFile(params: unknown) {
  const { file, ...ids } = channelIds.extend({ file: z.string().min(1).max(400).optional() }).parse(params);
  const dir = await realpath(channelStore.episodeDir(ids.profileId, ids.channelId, ids.episodeId));
  if (!file) return { dir };
  const path = await realpath(resolve(dir, file));
  if (!path.startsWith(dir + sep) || !['.mp4', '.jpg', '.jpeg', '.png', '.webm'].includes(extname(path).toLowerCase())) throw new Error("Arquivo fora do episódio.");
  return { dir, path };
}
/** Host images for scenes: the brand logo as data-asset="logo". */
async function motionAssets(): Promise<MotionAssets> {
  const brand = await brandStore?.get();
  return brand?.logo ? { logo: brand.logo } : {};
}
const CANVAS_SIZES = {
  "16:9": [1920, 1080],
  "9:16": [1080, 1920],
  "1:1": [1080, 1080],
  "4:5": [1080, 1350],
} as const;
const appearanceSchema = z
  .object({
    mode: z.enum(["light", "dark", "system"]),
    background: z.string().regex(/^#[0-9a-f]{6}$/i),
    foreground: z.string().regex(/^#[0-9a-f]{6}$/i),
  })
  .strict();
let appearance: z.infer<typeof appearanceSchema> = {
  mode: "dark",
  background: "#202020",
  foreground: "#e8e8e8",
};
let appearanceSave: Promise<void> = Promise.resolve();
function applyWindowAppearance() {
  nativeTheme.themeSource = appearance.mode;
  if (!window || window.isDestroyed()) return;
  window.setBackgroundColor(appearance.background);
  if (process.platform === "win32")
    window.setTitleBarOverlay({
      color: appearance.background,
      symbolColor: appearance.foreground,
      height: 40,
    });
}
/** Spec 3 E: system notifications for the autopilot (published, failed, queue empty). */
function notifyReels(results: { status: string; error?: string }[]) {
  if (!Notification.isSupported()) return;
  void publisher?.settings().then((s) => {
    if (s.pilot?.notify === false) return;
    const show = (title: string, body: string) => new Notification({ title, body, silent: false }).show();
    const published = results.filter((r) => r.status === "published").length;
    const failed = results.filter((r) => r.status === "failed");
    if (published) show("Videosell", published === 1 ? "Seu Reels foi publicado no Instagram." : `${published} Reels publicados no Instagram.`);
    if (failed.length) show("Videosell: um Reels não saiu", (failed[0].error ?? "Abra o Piloto automático para ver o motivo.").slice(0, 180));
    if (published && !(s.scheduled ?? []).some((e) => e.status === "scheduled"))
      show("Videosell: a fila acabou", "Não há mais Reels agendados. Crie mais ou adicione vídeos ao piloto.");
  }, () => undefined);
}
/** Spec 5: series store and the episode generator shared by the UI and the MCP tools. */
let seriesStore: SeriesStore;
const seriesRef = z.object({ profileId: z.string().max(64), seriesId: z.string().max(64) });

function episodeBrief(series: Series, episodes: Episode[], number: number, idea: string) {
  const previous = episodes.filter((e) => e.number < number && (e.summary || e.script)).slice(-4)
    .map((e) => `Ep. ${e.number} (${e.title}): ${e.summary ?? e.script?.hook ?? e.idea}`).join("\n") || "Nenhum: este é o primeiro.";
  const cast = series.characters.map((c) => `- ${c.name}${c.narrator ? " (narrador, sem avatar)" : ""}: ${c.role}. ${c.description} Jeito de falar: ${c.speech}.${c.quirk ? ` Mania: ${c.quirk}.` : ""}`).join("\n");
  const product = { never: "Nunca mostre o produto.", sometimes: "O produto pode aparecer resolvendo a cena, sem propaganda.", end: "Feche com o produto em uma fala curta." }[series.product];
  return `Escreva o roteiro do episódio ${number} da série "${series.title}" para um Reels vertical.
Premissa: ${series.premise}
Tom: ${series.tone}
Cenário habitual: ${series.setting}
O que nunca muda: ${series.rules}
Elenco (use os nomes exatamente assim):
${cast}
Episódios anteriores (continue a história e retome ganchos):
${previous}
Ideia deste episódio: ${idea}
Produto: ${product}
Regras: 25 a 45 segundos; falas de até ${MAX_WORDS} palavras; abrir no meio da ação; um conflito; uma virada; terminar em gancho para o próximo episódio; no máximo ${MAX_ON_SCENE} personagens por cena além do narrador.
Lugar de cada cena: qualquer lugar que a história pedir, em até 4 palavras (ex.: farol à beira-mar, feira livre, cozinha da loja); a cena é desenhada para ele. Hora: dia ou noite. Humores sugeridos: ${STORY_MOODS.join(", ")}.
Responda só com JSON: {"title":"...","scenes":[{"place":"quarto","time":"dia","lines":[{"who":"Nome","mood":"animado","text":"..."}]}],"hook":"gancho final em uma frase"}`;
}

async function generateEpisode(args: unknown) {
  const a = seriesRef.extend({ number: z.number().int().min(1), direction: z.unknown().optional() }).parse(args);
  const profile = await profileService.get(a.profileId);
  const { series, episodes } = await seriesStore.get(a.profileId, a.seriesId);
  const episode = episodes.find((e) => e.number === a.number);
  if (!episode?.script) throw new Error("Escreva o roteiro do episódio antes de gerar.");
  const characters = series.characters;
  const issues = validateScript(episode.script, characters.filter((c) => !c.narrator).map((c) => c.name)).filter((i) => !/dura cerca/.test(i.message));
  if (issues.length) throw new Error(`O roteiro precisa de ajuste: ${issues.map((i) => `${i.message} ${i.fix ?? ""}`).join(" ")}`);
  const byName = new Map(characters.map((c) => [c.name.toLowerCase(), c]));
  const avatarOf = (name: string): CastAvatar => {
    const id = byName.get(name.toLowerCase())?.avatar?.avatarId;
    if (id?.startsWith("base:")) return (BASE_AVATARS as readonly string[]).includes(id.slice(5)) ? (id.slice(5) as CastAvatar) : "companion";
    return id ? "film" : "film";
  };
  const speaking = [...new Set(spokenLines(episode.script).map((l) => l.who).filter((w) => w.toLowerCase() !== NARRATOR.toLowerCase()))];
  const usesFilmAvatar = speaking.some((n) => avatarOf(n) === "film") && !!profile.defaultAvatar;
  const created = await filmStudio.create({
    name: `${series.title} · Ep. ${episode.number}`.slice(0, 120),
    format: "historia",
    aspect: "9:16",
    ...(usesFilmAvatar ? { avatar: profile.defaultAvatar } : {}),
  });
  await filmStudio.write({
    film: created.film, path: "brand.js",
    content: "window.BRAND = " + JSON.stringify({ name: profile.brand.name || profile.name, handle: profile.handle, palette: { accent: profile.brand.accent, ink: profile.brand.ink, paper: profile.brand.paper } }) + ";",
  });
  const defaultVoice = profile.voice.voiceId === "default" ? {} : { provider: profile.voice.provider, voice: profile.voice.voiceId };
  const lines = spokenLines(episode.script).map((line) => {
    const c = byName.get(line.who.toLowerCase()) ?? (line.who.toLowerCase() === NARRATOR.toLowerCase() ? characters.find((x) => x.narrator) : undefined);
    return { text: line.text, ...(c?.voice ? { provider: c.voice.provider, voice: c.voice.voiceId } : defaultVoice) };
  });
  const voice = (await filmStudio.dialogue({ film: created.film, lines })) as { voiceEnd: number; duration: number; voices: number };
  const duration = Math.max(6, +(voice.voiceEnd + 2.4).toFixed(2));
  const cast = Object.fromEntries(speaking.map((n) => [n, usesFilmAvatar || avatarOf(n) !== "film" ? avatarOf(n) : "strategist"])) as Record<string, CastAvatar>;
  // Drawn episode (shot engine): the AI's sets and one shot per line, when the direction matches the script.
  let direction: ShotPlan | undefined;
  if (a.direction) {
    try {
      const { plan } = cleanShotPlan(a.direction);
      if (plan.shots.length === lines.length) direction = adaptEffects(plan, 1080, 1920);
    } catch {
      direction = undefined;
    }
  }
  if (direction) {
    const everyone = Object.fromEntries(characters.filter((c) => !c.narrator).map((c) => [c.name, avatarOf(c.name) === "film" ? (usesFilmAvatar ? "film" : "strategist") : avatarOf(c.name)]));
    await filmStudio.write({ film: created.film, path: "plano.json", content: JSON.stringify(direction, null, 1) });
    const music = direction.music ? await filmStudio.composeMusic({ film: created.film, mood: direction.music.mood, seconds: duration }).catch(() => undefined) : undefined;
    const sfx = await filmStudio.soundEffects({ film: created.film, seconds: duration }).catch(() => undefined);
    const fx = await filmStudio.shotEffects({ film: created.film, seconds: duration, width: 1080, height: 1920 }).catch(() => undefined);
    await filmStudio.write({
      film: created.film, path: "index.html",
      content: shotFilmHtml({ plan: direction, duration, voiceDuration: voice.duration, cast: everyone, hasFilmAvatar: usesFilmAvatar, captions: true, endCard: { text: series.cta || "Segue pra parte 2" }, ...(music ? { music: { file: music.file } } : {}), ...(sfx ? { sfx: { file: sfx.file } } : {}), ...(fx?.mounts ? { effects: fx.mounts } : {}) }),
    });
  } else
  await filmStudio.write({
    film: created.film, path: "index.html",
    content: storyFilmHtml({ script: toEngineText(episode.script, episode.number), duration, voiceDuration: voice.duration, cast, hasFilmAvatar: usesFilmAvatar, episode: { number: episode.number, series: series.title, cta: series.cta } }),
  });
  await profileService.linkProject(a.profileId, created.film).catch(() => undefined);
  const frozen = Object.fromEntries(characters.map((c) => [c.name, { ...(c.avatar ? { avatarId: c.avatar.avatarId, revision: c.avatar.revision } : {}), ...(c.voice ? { provider: c.voice.provider, voiceId: c.voice.voiceId } : {}) }]));
  await seriesStore.updateEpisode(a.profileId, a.seriesId, a.number, { filmId: created.film, cast: frozen });
  const check = (await filmStudio.check({ film: created.film })) as { errors: string[]; warnings: string[] };
  return {
    film: created.film, duration, check,
    warnings: voice.voices < 2 && speaking.length > 1 ? ["Só uma voz disponível: todos os personagens falam com a mesma voz. Instale outra voz em Ajustes › Vozes."] : [],
    next: "render_film com este film; depois episode_update com output e state 'ready'.",
  };
}

let chatBusy = false;
const allowedFiles = new Set<string>();
const controllers = new Map<string, AbortController>();
let past: Project[] = [];
let future: Project[] = [];
let state: AppSnapshot = {
  project: createProject(),
  messages: [],
  jobs: [],
  activities: [],
  onboarding: { dismissed: false, transcriptionReady: false },
  packages: [],
  connection: { status: "disconnected", models: [] },
  busy: false,
  canUndo: false,
  canRedo: false,
};

function emit() {
  if (state.onboarding)
    state.onboarding.transcriptionReady = state.packages.some(
      (item) => item.id === "faster-whisper-base" && item.installed,
    );
  state = {
    ...state,
    busy: chatBusy || controllers.size > 0,
    canUndo: past.length > 0,
    canRedo: future.length > 0,
  };
  if (window && !window.isDestroyed())
    window.webContents.send("editor:event", { type: "state", state });
  return structuredClone(state);
}
function activity(entry: AgentActivity) {
  state.activities = [
    ...(state.activities || []).filter((item) => item.id !== entry.id),
    entry,
  ].slice(-200);
  emit();
}
/** Blank canvases carry silent audio: there is nothing to transcribe in them. */
const isCanvas = (path: string) =>
  dirname(resolve(path)) === resolve(cacheDir) &&
  /^canvas-[\w-]+\.mp4$/i.test(path.split(/[\\/]/).pop() ?? "");
async function requireTranscription(signal?: AbortSignal) {
  // Narrated canvases caption the voice track, which already has word timings.
  if (
    (state.project.audio ?? []).some(
      (t) => t.kind === "voice" && t.words?.length,
    ) &&
    state.project.media.every(
      (media) => !media.hasAudio || isCanvas(media.path),
    )
  )
    return;
  const missing = state.project.media.some(
    (media) =>
      media.hasAudio &&
      !state.project.words.some((word) => word.mediaId === media.id),
  );
  if (!missing && state.project.words.length) return;
  if (!state.project.media.some((media) => media.hasAudio))
    throw new Error("Este vídeo não tem áudio para transcrever.");
  state.packages = await packages.list();
  if (
    !state.packages.some(
      (item) => item.id === "faster-whisper-base" && item.installed,
    )
  ) {
    state.onboarding = {
      dismissed: !!state.onboarding?.dismissed,
      transcriptionReady: false,
    };
    emit();
    throw new Error(
      "Instale o pacote Transcrição local na aba Pacotes. Depois, a fala será transcrita no seu computador para remover muletas e criar legendas.",
    );
  }
  signal?.throwIfAborted();
  if (missing) await transcribe(false, signal);
  if (!state.project.words.length)
    throw new Error(
      "Não foi encontrada fala no vídeo. Você ainda pode cortar e remover pausas manualmente.",
    );
}
function message(role: ChatMessage["role"], text: string) {
  state.messages.push({
    id: randomUUID(),
    role,
    text,
    createdAt: new Date().toISOString(),
  });
  emit();
}
function replaceProject(project: Project, record = true) {
  if (record) {
    past.push(structuredClone(state.project));
    past = past.slice(-100);
    future = [];
  }
  state.project = project;
  state.project.updatedAt = new Date().toISOString();
  emit();
}
function idle() {
  if (chatBusy || controllers.size)
    throw new Error(
      "Aguarde a operação atual ou cancele antes de trocar o projeto.",
    );
}
async function allowProjectFiles() {
  const nextFiles = new Set<string>();
  for (const media of [
    ...state.project.media,
    ...(state.project.audio ?? []).map((track) => ({ path: track.path })),
  ] as { path: string; thumbnail?: string; proxy?: string }[])
    for (const path of [media.path, media.thumbnail, media.proxy])
      if (path) {
        try {
          nextFiles.add(await realpath(path));
        } catch {
          /* Missing source is shown on opening, never silently substituted. */
        }
      }
  // Replace the allowlist atomically so existing range requests never see an empty list.
  allowedFiles.clear();
  for (const path of nextFiles) allowedFiles.add(path);
}
/** Analyses a reference video (file or link) into a mold: cuts, rhythm, colours and speech, with keyframes. */
async function referenceAnalysis(args: Record<string, unknown>) {
  const a = z
    .object({ path: z.string().max(2000).optional(), url: z.string().url().max(2000).optional() })
    .strict()
    .refine((v) => Boolean(v.path) !== Boolean(v.url), "Informe o arquivo (path) ou o link (url) do vídeo de referência.")
    .parse(args);
  const root = join(cacheDir, "references");
  return job("inspection", "Analisando o vídeo de referência…", async (signal, progress) => {
    const file = a.url ? (progress(2, "Baixando a referência…"), await fetchReference(a.url, root, signal)) : a.path!;
    if (!isAbsolute(file)) throw new Error("Use o caminho absoluto do vídeo.");
    const blueprint = await analyzeReference(
      file,
      {
        root,
        transcribe: (path, duration, s, p) =>
          packages.transcribe({ id: `reference-${basename(path)}`, name: "Referência", path, duration, width: 1, height: 1, fps: 1, hasAudio: true }, cacheDir, (v) => p(v), s),
      },
      signal,
      (v, label) => progress(Math.round(v * 100), label),
    );
    const images: string[] = [];
    const step = Math.max(1, Math.ceil(blueprint.shots.length / 8));
    for (let i = 0; i < blueprint.shots.length && images.length < 8; i += step)
      images.push(`data:image/jpeg;base64,${(await readFile(blueprint.shots[i].frame)).toString("base64")}`);
    return { ...blueprint, images };
  });
}

async function job<T>(
  kind: string,
  label: string,
  run: (
    signal: AbortSignal,
    progress: (percent: number, label?: string) => void,
  ) => Promise<T>,
  parentSignal?: AbortSignal,
): Promise<T> {
  const entry: Job = {
    id: randomUUID(),
    startedAt: new Date().toISOString(),
    kind,
    label,
    status: "running",
    progress: 0,
  };
  state.jobs = [...state.jobs.slice(-19), entry];
  const controller = new AbortController();
  const abortFromParent = () => controller.abort();
  if (parentSignal?.aborted) controller.abort();
  parentSignal?.addEventListener("abort", abortFromParent, { once: true });
  controllers.set(entry.id, controller);
  emit();
  try {
    controller.signal.throwIfAborted();
    const result = await run(controller.signal, (percent, text) => {
      entry.progress = Math.min(100, Math.max(0, percent));
      if (text) entry.label = text;
      emit();
    });
    controller.signal.throwIfAborted();
    entry.status = "completed";
    entry.progress = 100;
    if (typeof result === "string") {
      entry.output = result;
      allowedFiles.add(await realpath(result));
    }
    return result;
  } catch (error) {
    entry.status = controller.signal.aborted ? "cancelled" : "failed";
    entry.error = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    parentSignal?.removeEventListener("abort", abortFromParent);
    entry.finishedAt = new Date().toISOString();
    controllers.delete(entry.id);
    emit();
  }
}

async function importPaths(value: unknown) {
  idle();
  const paths = z
    .object({ paths: z.array(z.string().min(1)).min(1).max(50) })
    .parse(value).paths;
  const imported = await job(
    "import",
    "Preparando mídia…",
    async (signal, progress) => {
      const items = [];
      for (let index = 0; index < paths.length; index++) {
        signal.throwIfAborted();
        if (
          ![".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v", ".mts"].includes(
            extname(paths[index]).toLowerCase(),
          )
        )
          throw new Error("Formato de vídeo não aceito.");
        const source = await realpath(paths[index]);
        items.push(await probeMedia(source, cacheDir, { signal }));
        signal.throwIfAborted();
        progress(((index + 1) / paths.length) * 100);
      }
      return items;
    },
  );
  const project = structuredClone(state.project);
  if (!project.media.length && imported[0]) {
    const scale = Math.min(
      1,
      7680 / Math.max(imported[0].width, imported[0].height),
    );
    project.settings.width = Math.max(
      64,
      Math.floor((imported[0].width * scale) / 2) * 2,
    );
    project.settings.height = Math.max(
      64,
      Math.floor((imported[0].height * scale) / 2) * 2,
    );
    project.settings.fps = Math.min(120, Math.max(1, imported[0].fps));
    project.name = imported[0].name.replace(/\.[^.]+$/, "");
  }
  for (const media of imported)
    if (!project.media.some((existing) => existing.id === media.id))
      project.media.push(media);
  project.clips.push(
    ...imported.map((media) => ({
      id: randomUUID(),
      mediaId: media.id,
      start: 0,
      end: media.duration,
      speed: 1,
      zoom: 1,
      muted: false,
    })),
  );
  // Register sources before notifying the renderer; otherwise its first video request can race into 403.
  for (const media of imported)
    for (const path of [media.path, media.thumbnail, media.proxy])
      if (path) allowedFiles.add(await realpath(path));
  replaceProject(project);
  return emit();
}
async function transcribe(force = false, parentSignal?: AbortSignal) {
  const sourceProjectId = state.project.id;
  const sources = state.project.media.filter(
    (media) =>
      media.hasAudio &&
      (force || !state.project.words.some((word) => word.mediaId === media.id)),
  );
  if (!sources.length) {
    if (state.project.words.length) return emit();
    throw new Error("Importe um vídeo com fala para transcrever.");
  }
  const words = await job(
    "transcription",
    "Transcrevendo localmente…",
    async (signal, progress) => {
      const results = [];
      for (let i = 0; i < sources.length; i++)
        results.push(
          ...(await packages.transcribe(
            sources[i],
            cacheDir,
            (value) => progress((i * 100 + value) / sources.length),
            signal,
            force,
          )),
        );
      return results;
    },
    parentSignal,
  );
  parentSignal?.throwIfAborted();
  if (state.project.id !== sourceProjectId)
    throw new Error("O projeto mudou durante a transcrição.");
  replaceProject({
    ...structuredClone(state.project),
    words: [
      ...state.project.words.filter(
        (word) => !sources.some((source) => source.id === word.mediaId),
      ),
      ...words,
    ],
  });
  message(
    "system",
    `Transcrição local concluída: ${words.length} palavras. Nenhum áudio foi enviado para uma API.`,
  );
  return emit();
}
async function executeCommand(value: unknown) {
  const command = z
    .object({
      name: z.enum([
        "remove_range",
        "trim",
        "split",
        "delete_clip",
        "zoom",
        "speed",
        "clip_style",
        "captions",
        "normalize",
        "overlay",
        "motion",
        "delete_motion",
        "audio",
        "delete_audio",
        "remove_silence",
        "remove_fillers",
        "preset",
        "hook",
        "reset",
        "rename",
      ]),
      args: z.record(z.string(), z.unknown()),
    })
    .parse(value) as EditCommand;
  if (!state.project.media.length && command.name !== "rename")
    throw new Error("Importe um vídeo primeiro.");
  try {
    await job(
      "edit",
      toolActivityLabel(
        "edit_project",
        command as unknown as Record<string, unknown>,
      ),
      async (signal, progress) => {
        if (
          command.name === "remove_fillers" ||
          command.name === "preset" ||
          (command.name === "captions" && command.args.enabled === true)
        )
          await requireTranscription(signal);
        const before = state.project;
        if (command.name === "remove_silence" || command.name === "preset") {
          const ranges = [];
          for (let i = 0; i < before.media.length; i++) {
            const media = before.media[i];
            if (media.hasAudio)
              ranges.push(
                ...(
                  await detectSilences(media, {
                    signal,
                    onProgress: (value) =>
                      progress(
                        ((i * 100 + value) / before.media.length) * 0.9,
                        `Analisando pausas: ${media.name}`,
                      ),
                  })
                ).map((range) => ({
                  ...range,
                  mediaId: media.id,
                })),
              );
            progress(((i + 1) / before.media.length) * 90);
          }
          command.args = { ...command.args, ranges };
        }
        signal.throwIfAborted();
        progress(95, "Aplicando edição à timeline…");
        const after = applyCommand(before, command);
        signal.throwIfAborted();
        if (state.project !== before)
          throw new Error("O projeto mudou durante a edição.");
        replaceProject(after);
        const removed = Math.max(
          0,
          projectDuration(before) - projectDuration(after),
        );
        const summaries: Partial<Record<EditCommand["name"], string>> = {
          remove_silence:
            removed > 0.001
              ? `Pausas removidas: ${removed.toFixed(2)} s. A timeline já foi atualizada.`
              : "Análise concluída: nenhuma pausa removível de pelo menos 0,32 s foi encontrada nos trechos atuais.",
          remove_fillers:
            removed > 0.001
              ? `Muletas removidas: ${removed.toFixed(2)} s. A timeline já foi atualizada.`
              : "Análise concluída: nenhuma muleta reconhecida foi encontrada nos trechos atuais da transcrição.",
          preset: `Edição limpa aplicada: ${removed.toFixed(2)} s removidos; zooms e normalização de áudio configurados.`,
          captions: command.args.enabled
            ? "Legendas atualizadas. O estilo aparece na prévia e será usado na exportação."
            : "Legendas desativadas.",
        };
        const summary =
          summaries[command.name] ||
          `${toolActivityLabel("edit_project", command as unknown as Record<string, unknown>)}: concluído.`;
        progress(100, summary);
        message("system", summary);
      },
    );
  } catch (error) {
    message("system", error instanceof Error ? error.message : String(error));
    throw error;
  }
  return emit();
}
async function runChatCommand(value: unknown) {
  idle();
  const input = chatCommandRequest.parse(value);
  const { definition, options } = resolveChatCommand(
    input.id,
    state.project,
    input.options,
    input.context,
  );
  const id = definition.id;
  if (!["desfazer", "refazer"].includes(id) && !state.project.media.length)
    throw new Error("Importe um vídeo antes de aplicar comandos.");
  const display = `/${id}${options.text ? ` ${options.text}` : options.items?.length ? ` ${options.items.join(" | ")}` : ""}${definition.range ? ` · ${options.start!.toFixed(2)}–${options.end!.toFixed(2)} s` : ""}`;
  if (id === "animar")
    return request("sendChat", {
      text: `Crie uma animação original no projeto usando a ferramenta motion. Pedido do usuário: ${options.text}. Intervalo EXATO na timeline editada: ${options.start} a ${options.end} segundos. Preserve vídeo, voz e demais ajustes; use HTML/CSS e GSAP declarativo se necessário. Leia o projeto antes. Não exporte automaticamente.`,
      displayText: display,
      model: input.model,
      reasoningEffort: input.reasoningEffort,
    });
  message("user", display);
  try {
    if (id === "desfazer" || id === "refazer") {
      if (!(id === "desfazer" ? past.length : future.length))
        throw new Error(`Não há alterações para ${id}.`);
      await request(id === "desfazer" ? "undo" : "redo");
      message(
        "system",
        id === "desfazer" ? "Última edição desfeita." : "Edição refeita.",
      );
      return emit();
    }
    if (id === "transcrever") return await transcribe(false);
    if (id === "exportar") return await exportVideo();
    const primitive: Record<string, EditCommand> = {
      "edicao-limpa": { name: "preset", args: {} },
      "remover-pausas": { name: "remove_silence", args: {} },
      "remover-muletas": { name: "remove_fillers", args: {} },
      normalizar: {
        name: "normalize",
        args: { enabled: true, targetLufs: -14 },
      },
      legendar: {
        name: "captions",
        args: { enabled: true, style: { presetId: "clean-phrase" } },
      },
      "legenda-karaoke": {
        name: "captions",
        args: { enabled: true, style: { presetId: "karaoke" } },
      },
      "legenda-palavra": {
        name: "captions",
        args: { enabled: true, style: { presetId: "word-pop" } },
      },
      "sem-legendas": { name: "captions", args: { enabled: false } },
    };
    if (primitive[id]) return await executeCommand(primitive[id]);
    await job(
      "command",
      `Aplicando ${definition.label}…`,
      async (signal, progress) => {
        if (!state.project.clips.length)
          throw new Error(
            "Adicione um clipe à timeline antes de aplicar este comando.",
          );
        const before = state.project;
        progress(20, `Preparando ${definition.label}…`);
        const after = applyNativeChatCommand(
          before,
          id,
          options,
          input.context,
        );
        signal.throwIfAborted();
        if (state.project !== before)
          throw new Error("O projeto mudou durante o comando.");
        replaceProject(after);
        const duration = projectDuration(after);
        progress(100, `${definition.label} aplicado à timeline.`);
        message(
          "system",
          `${definition.label} aplicado. ${definition.range ? `Intervalo original ${options.start!.toFixed(2)}–${options.end!.toFixed(2)} s. ` : ""}${["timelapse", "camera-lenta"].includes(id) ? `Nova duração: ${duration.toFixed(2)} s. ` : ""}Você pode ajustar ou desfazer. O vídeo ainda não foi exportado.`,
        );
      },
    );
    return emit();
  } catch (error) {
    // Primitive edit/transcription/export functions already report their own progress;
    // command validation/render failures must still be visible in conversation.
    const text = error instanceof Error ? error.message : String(error);
    if (state.messages.at(-1)?.text !== text) message("system", text);
    throw error;
  }
}
/** Scenes first (cached), then the FFmpeg export. Shared by the export dialog, agent exports and reviews. */
async function renderAndExport(
  snapshot: Project,
  output: string,
  signal: AbortSignal,
  onProgress: (value: number, label?: string) => void,
) {
  const motions = await renderMotions(snapshot, {
    cache: join(cacheDir, "motions"),
    packages: packages.root,
    resources,
    worker: join(here, "render-motion.js"),
    signal,
    assets: await motionAssets(),
    onProgress: (p, label) => onProgress(p * 0.35, label),
  });
  await exportProject(snapshot, output, {
    signal,
    onProgress: (p) => onProgress(motions.length ? 35 + p * 0.65 : p),
    motions,
    fontPath: join(resources, "fonts", "Barlow-Regular.ttf"),
  });
}
async function exportVideo(destination: "dialog" | "videos" = "dialog") {
  if (!state.project.clips.length) throw new Error("A timeline está vazia.");
  let output: string;
  if (destination === "videos") {
    // Agents finish unattended: a fresh name in Videos/CutRoom, never an existing file.
    const folder = join(app.getPath("videos"), "CutRoom");
    await mkdir(folder, { recursive: true });
    const safe =
      state.project.name
        .replace(/[^\p{L}\p{N} _-]+/gu, "")
        .trim()
        .slice(0, 80) || "video";
    output = join(
      folder,
      `${safe}-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-")}.mp4`,
    );
  } else {
    const result = await dialog.showSaveDialog(window!, {
      title: "Exportar vídeo",
      defaultPath: `${state.project.name}-editado.mp4`,
      filters: [{ name: "Vídeo MP4", extensions: ["mp4"] }],
    });
    if (result.canceled || !result.filePath) {
      emit();
      return undefined;
    }
    output = resolve(
      result.filePath.endsWith(".mp4")
        ? result.filePath
        : `${result.filePath}.mp4`,
    );
  }
  if (
    state.project.media.some(
      (media) => resolve(media.path).toLowerCase() === output.toLowerCase(),
    )
  )
    throw new Error(
      "Escolha outro nome: o arquivo original deve ser preservado.",
    );
  const snapshot = structuredClone(state.project);
  await job(
    "export",
    "Exportando no seu computador…",
    async (signal, onProgress) => {
      await renderAndExport(snapshot, output, signal, onProgress);
      return output;
    },
  );
  message("system", `Exportação concluída: ${output}`);
  emit();
  return output;
}
async function executeTool(
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (isProfileTool(name)) return dispatchProfileTool(name, args);
  if (isAvatarTool(name)) return dispatchAvatarTool(name, args);
  if (isChannelTool(name)) return dispatchChannelTool(name, args);
  if (name === "get_project") return structuredClone(state.project);
  if (name === "edit_project") {
    await executeCommand(args);
    return { project: state.project, applied: true };
  }
  if (name === "transcribe") {
    await transcribe();
    return { words: state.project.words };
  }
  if (name === "job_status")
    return {
      jobs: state.jobs
        .slice(-6)
        .map(
          ({ kind, label, progress, status, error, output, finishedAt }) => ({
            kind,
            label,
            progress: Math.round(progress),
            status,
            ...(error ? { error } : {}),
            ...(output ? { output } : {}),
            ...(finishedAt ? { finishedAt } : {}),
          }),
        ),
    };
  if (name === "export_video" && args.destination === "videos") {
    // MCP clients cut tool calls at ~60 s; a long export keeps running and job_status reports it.
    const running = exportVideo("videos");
    running.catch(() => undefined);
    const output = await Promise.race([
      running,
      new Promise<null>((done) => setTimeout(() => done(null), 40_000)),
    ]);
    if (output === null)
      return {
        exported: false,
        status: "exporting",
        message:
          "A exportação continua no computador do usuário. Chame job_status em 30–60 s; quando o job de export estiver completed, output é o caminho do MP4.",
        jobs: state.jobs.filter((job) => job.kind === "export").slice(-1),
      };
    return { exported: !!output, path: output };
  }
  if (name === "export_video") {
    const destination = args.destination === "videos" ? "videos" : "dialog";
    const output = await exportVideo(destination);
    return {
      exported: !!output,
      ...(output
        ? { path: output }
        : { message: "Exportação cancelada pelo usuário." }),
      jobs: state.jobs.filter((job) => job.kind === "export").slice(-1),
    };
  }
  const studioTools: Record<
    string,
    (a: Record<string, unknown>) => Promise<unknown> | unknown
  > = {
    add_audio: (a) => studio.addAudio(a),
    list_voices: (a) => studio.listVoices(a.provider as never),
    add_voiceover: (a) => studio.addVoiceover(a),
    search_music: (a) => studio.searchMusic(a),
    add_music: (a) => studio.addMusic(a),
    get_brand: () => studio.getBrand(),
    list_formats: () => studio.listFormats(),
    get_format_guide: (a) => studio.getFormatGuide(a),
    render_frame: (a) => studio.renderFrame(a),
    review_video: (a) => studio.reviewVideo(a),
    create_film: (a) => filmStudio.create(a),
    update_film_avatar: (a) => filmStudio.updateFilmAvatar(a),
    list_films: () => filmStudio.list(),
    film_voiceover: (a) => filmStudio.voiceover(a),
    film_asset: (a) => filmStudio.asset(a),
    compose_music: (a) => filmStudio.composeMusic(a),
    film_sfx: (a) => filmStudio.soundEffects(a),
    film_shot_effects: (a) => filmStudio.shotEffects(a),
    write_film_file: (a) => filmStudio.write(a),
    read_film_file: (a) => filmStudio.read(a),
    film_check: (a) => filmStudio.check(a),
    film_dialogue: (a) => filmStudio.dialogue(a),
    series_list: (a) => seriesStore.list(z.object({ profileId: z.string().max(64) }).parse(a).profileId),
    series_create: (a) => { const { profileId, ...rest } = a as { profileId: string }; return seriesStore.create(profileId, rest); },
    series_get: (a) => { const r = seriesRef.parse(a); return seriesStore.get(r.profileId, r.seriesId); },
    series_update: (a) => { const { profileId, seriesId, ...rest } = a as { profileId: string; seriesId: string }; return seriesStore.update(profileId, seriesId, rest); },
    series_delete: (a) => { const r = seriesRef.extend({ confirm: z.literal(true) }).parse(a); return seriesStore.remove(r.profileId, r.seriesId, r.confirm); },
    character_upsert: (a) => { const r = seriesRef.extend({ character: z.unknown() }).parse(a); return seriesStore.upsertCharacter(r.profileId, r.seriesId, r.character); },
    episode_create: (a) => { const r = seriesRef.extend({ title: z.string(), idea: z.string().optional() }).parse(a); return seriesStore.createEpisode(r.profileId, r.seriesId, { title: r.title, idea: r.idea ?? "" }); },
    episode_write_script: async (a) => {
      const r = seriesRef.extend({ number: z.number().int().min(1) }).parse(a);
      const { series, episodes } = await seriesStore.get(r.profileId, r.seriesId);
      const ep = episodes.find((e) => e.number === r.number);
      if (!ep) throw new Error("Episódio não encontrado.");
      return { brief: episodeBrief(series, episodes, ep.number, ep.idea || ep.title), next: "Escreva o JSON pedido e salve com episode_update { script }. Depois episode_generate." };
    },
    episode_update: (a) => { const { profileId, seriesId, number, ...rest } = a as { profileId: string; seriesId: string; number: number }; return seriesStore.updateEpisode(profileId, seriesId, number, rest); },
    episode_generate: (a) => generateEpisode(a),
    film_capture_page: (a) => filmStudio.capture(a),
    analyze_reference: async (a) => {
      const r = await referenceAnalysis(a);
      return { ...blueprintSummary(r), style: referenceStyle(r), images: r.images };
    },
    list_effects: (a) => filmStudio.listEffects(a),
    film_add_effect: (a) => filmStudio.addEffect(a),
    film_review: (a) => filmStudio.review(a),
    // With a key but no accounts yet (key saved outside the Publish screen), look them up once.
    instagram_accounts: async () => {
      const s = await publisher.settings();
      return s.hasKey && !s.accounts.length ? publisher.refresh() : s;
    },
    schedule_reel: (a) => publisher.schedule(a),
    schedule_reels_daily: (a) => publisher.scheduleSeries(a),
    cancel_scheduled_reel: (a) =>
      publisher.cancelScheduled(
        z
          .object({ id: z.string().max(40) })
          .strict()
          .parse(a).id,
      ),
    open_mcp_setup: (a) => {
      const { reason } = z.object({ reason: z.enum(["search", "general"]).optional() }).strict().parse(a);
      if (!window || window.isDestroyed()) throw new Error("A janela do Videosell está fechada.");
      window.webContents.send("editor:event", { type: "mcp", reason: reason === "search" ? "search" : undefined });
      if (window.isMinimized()) window.restore();
      window.focus();
      return {
        opened: true,
        message:
          "A janela 'Usar pelo seu agente' está aberta no Videosell. Explique ao usuário: o Videosell não busca na internet; conectando o Videosell ao Claude Code ou ao Codex (uma vez), ele pode pedir tudo pelo chat do agente, que pesquisa com fontes e monta o vídeo aqui, sem precisar mexer no app.",
      };
    },
    open_studio: (a) => {
      const { tab } = z
        .object({
          tab: z.enum(["start", "brand", "voices", "films", "publish"]),
        })
        .strict()
        .parse(a);
      if (!window || window.isDestroyed())
        throw new Error("A janela do Videosell está fechada.");
      window.webContents.send("editor:event", { type: "studio", tab });
      if (window.isMinimized()) window.restore();
      window.focus();
      return {
        opened: tab,
        message:
          "A tela está aberta no Videosell. Peça ao usuário para preencher e avisar quando terminar.",
      };
    },
    publish_reel: async (a) => {
      // Publishing waits for Meta to process the video (can pass 60 s): answer within 40 s, keep going.
      const task = publisher.publish(a);
      task.catch(() => undefined);
      const done = await Promise.race([
        task.then((r) => ({ status: "published", ...r })),
        new Promise<undefined>((r) => setTimeout(() => r(undefined), 40_000)),
      ]);
      return (
        done ?? {
          status: "publishing",
          message:
            "O Reels está sendo publicado. Consulte job_status (job publish) em 30–60 s; não publique de novo.",
        }
      );
    },
    film_stills: (a) => filmStudio.stills(a),
    render_film: (a) => filmStudio.render(a),
  };
  if (studioTools[name]) return studioTools[name](args);
  if (name === "inspect_frame") {
    const { mediaId, time } = z
      .object({ mediaId: z.string(), time: z.number().finite().min(0) })
      .parse(args);
    const media = state.project.media.find((source) => source.id === mediaId);
    if (!media || time >= media.duration)
      throw new Error("Quadro fora da fonte selecionada.");
    const frame = join(cacheDir, `inspect-${randomUUID()}.jpg`);
    await job(
      "inspection",
      "Inspecionando quadro do vídeo…",
      async (signal) => {
        await runProcess(
          ffmpegPath,
          [
            "-hide_banner",
            "-loglevel",
            "error",
            "-ss",
            String(time),
            "-i",
            media.path,
            "-frames:v",
            "1",
            "-vf",
            "scale=960:-2",
            "-y",
            frame,
          ],
          { signal },
        );
      },
    );
    return {
      imageUrl: `data:image/jpeg;base64,${(await readFile(frame)).toString("base64")}`,
      text: `Frame real de ${media.name}, tempo na fonte ${time}s.`,
    };
  }
  if (name === "create_blank_canvas") {
    const {
      duration = 15,
      color = "#151515",
      name: canvasName = "Canvas Motion",
      aspect,
    } = z
      .object({
        duration: z.number().min(1).max(600).default(15),
        color: z
          .string()
          .regex(/^#[0-9a-f]{6}$/i)
          .default("#151515"),
        name: z.string().max(100).default("Canvas Motion"),
        aspect: z.enum(["16:9", "9:16", "1:1", "4:5"]).optional(),
      })
      .parse(args);
    // The first media sets the export size, so a vertical canvas makes a vertical project.
    const [canvasW, canvasH] = state.project.media.length
      ? [state.project.settings.width, state.project.settings.height]
      : CANVAS_SIZES[aspect ?? "16:9"];
    const canvasColorHex = color.replace("#", "0x");
    const canvasFile = join(cacheDir, `canvas-${randomUUID()}.mp4`);
    await runProcess(
      ffmpegPath,
      [
        "-f",
        "lavfi",
        "-i",
        `color=c=${canvasColorHex}:s=${canvasW}x${canvasH}:r=30:d=${duration}`,
        "-f",
        "lavfi",
        "-i",
        "anullsrc=channel_layout=stereo:sample_rate=48000",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        "-y",
        canvasFile,
      ],
      { signal: new AbortController().signal },
    );
    await importPaths({ paths: [canvasFile] });
    if (
      state.project.name === "Novo projeto" ||
      state.project.name.startsWith("canvas-")
    ) {
      state.project.name = canvasName;
      emit();
    }
    return {
      success: true,
      duration,
      color,
      size: `${state.project.settings.width}x${state.project.settings.height}`,
      project: state.project,
      message: `Canvas de ${duration}s criado com sucesso. Agora você pode adicionar motions, títulos e efeitos no intervalo de 0 a ${duration}s!`,
    };
  }
  if (name === "import_media") {
    const { paths } = z
      .object({
        paths: z.array(z.string().min(1)).min(1).max(50),
      })
      .parse(args);
    await importPaths({ paths });
    return {
      success: true,
      imported: paths.length,
      project: state.project,
    };
  }
  throw new Error("Ferramenta não autorizada.");
}

/** Estúdio de Canais Dark: store, jobs (resumed on open) and the MCP tools. */
function setupChannelStudio() {
  const store = new ChannelStore(userDir);
  channelStore = store;
  const jobs = new JobRunner(join(userDir, "jobs"));
  dispatchChannelTool = createChannelToolDispatcher({
    store,
    jobs,
    secret: (name) => secretStore.get(name),
    kit: { gsap: createRequire(import.meta.url).resolve("gsap/dist/gsap.min.js"), fontsDir: join(resources, "film-kit", "fonts") },
    runner: async () => {
      if (!(await motionPackageInfo(packages.root)).installed)
        throw Object.assign(new Error("Instale Efeitos e animações na aba Pacotes: as cenas do canal usam esse renderizador."), { code: "RENDERER_MISSING" });
      return { worker: join(here, "render-motion.js"), browser: process.env.CHROME_PATH || motionBrowser(packages.root) };
    },
    // Whisper local by default; ElevenLabs Scribe when the local package is missing and there is a key.
    transcriber: async () => {
      if ((await packages.list())[0]?.installed)
        return async (file, { signal }) => {
          const duration = await channelDuration(file, { signal });
          const info = await stat(file);
          const media = { id: `canal-${info.size}-${Math.round(info.mtimeMs)}`, name: "Narração", path: file, duration, width: 1, height: 1, fps: 1, hasAudio: true };
          const words = await packages.transcribe(media as never, cacheDir, () => undefined, signal, true);
          return words.map((w) => ({ text: w.text, start: w.start, end: w.end }));
        };
      const key = await secretStore.get("voice.elevenlabs");
      if (key) return scribeTranscriber(key);
      throw Object.assign(new Error("Instale a Transcrição local na aba Pacotes (ou configure a ElevenLabs para usar o Scribe)."), { code: "TRANSCRIBER_MISSING" });
    },
    speaker: async (voice) => {
      if (voice.provider === "elevenlabs") {
        const key = await secretStore.get("voice.elevenlabs");
        if (!key) throw Object.assign(new Error("Configure a chave da ElevenLabs em Vozes."), { code: "VOICE_KEY_MISSING" });
        return elevenLabsSpeaker(key, voice);
      }
      if (voice.provider === "fish") {
        const key = await secretStore.get("voice.fish");
        if (!key) throw Object.assign(new Error("Configure a chave da Fish Audio em Vozes."), { code: "VOICE_KEY_MISSING" });
        return (text, { signal }) => fishSpeech({ apiKey: key, referenceId: voice.voiceId, text, model: voice.modelId, speed: voice.speed, signal });
      }
      if (voice.provider === "openai") {
        const key = await secretStore.get("voice.openai");
        if (!key) throw Object.assign(new Error("Configure a chave da OpenAI em Vozes."), { code: "VOICE_KEY_MISSING" });
        return (text, { signal }) => openAiSpeech({ apiKey: key, voice: voice.voiceId || "onyx", text, signal });
      }
      if (voice.provider === "kokoro") return (text, { signal }) => packages.kokoroSpeak(text, voice.voiceId || undefined, join(cacheDir, "voice"), signal);
      return async (text, { signal }) => {
        const dir = join(cacheDir, "voice");
        await mkdir(dir, { recursive: true });
        const s = signal ?? new AbortController().signal;
        return localSpeech(text, voice.voiceId || undefined, s, dir, (path) => probeAudio(path, s));
      };
    },
    series: async (profileId, seriesId) => (await seriesStore.get(profileId, seriesId)).series,
  });
  void jobs.resumeInterrupted().catch(() => undefined);
}

async function executeDesktopMcpTool(
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (isProfileTool(name))
    return dispatchProfileTool(name, args, DESKTOP_MCP_PROFILE_CALLER);
  return executeTool(name, args);
}

async function connectCodex(value: unknown = {}) {
  const config = z
    .object({
      provider: z.enum(AGENT_PROVIDERS).default("codex"),
      apiKey: z.string().trim().max(1000).optional(),
      baseUrl: z.string().trim().max(2000).optional(),
      model: z.string().trim().min(1).max(200).optional(),
      cliPath: z.string().trim().max(2000).optional(),
      interactive: z.boolean().optional(),
    })
    .parse(value);
  if (chatBusy) throw new Error("Cancele a conversa antes de reconectar.");
  const generation = ++connectionGeneration;
  codex?.disconnect();
  state.connection = {
    status: "connecting",
    provider: config.provider,
    models: [],
  };
  emit();
  const instructions = await readFile(
    join(resources, "presets", "edicao-limpa.md"),
    "utf8",
  );
  if (generation !== connectionGeneration)
    throw new Error("Conexão substituída.");
  const options = {
    workspace: join(userDir, "agent-workspace"),
    instructions,
    openUrl: (url: string) => {
      if (config.interactive === false) return;
      if (/^https:\/\/(auth\.openai\.com|chatgpt\.com|auth0\.openai\.com)\//.test(url)) void shell.openExternal(url);
    },
    onActivity: (entry: AgentActivity) => {
      if (generation === connectionGeneration) activity(entry);
    },
    onStatus: (info: import("./core/codex").CodexStatus) => {
      if (
        generation === connectionGeneration &&
        state.connection.status !== "disconnected"
      ) {
        state.connection = {
          status: "connected",
          provider: config.provider,
          ...info,
        };
        emit();
      }
    },
    onText: (text: string) => {
      if (generation !== connectionGeneration) return;
      const last = state.messages.at(-1);
      if (last?.role === "assistant") last.text += text;
      else message("assistant", text);
      emit();
    },
    onTool: async (name: string, args: Record<string, unknown>) => {
      if (generation !== connectionGeneration)
        throw new Error("Conexão encerrada.");
      return executeTool(name, args);
    },
  };
  let client: AgentClient | undefined;
  try {
    client =
      config.provider === "codex"
        ? new CodexClient(options)
        : config.provider === "claude-code"
          ? new ClaudeAgentClient(options, config)
          : new ApiAgentClient(options, config);
    codex = client;
    const info = await client.connect(config.apiKey);
    if (generation !== connectionGeneration) {
      client.disconnect();
      throw new Error("Conexão substituída.");
    }
    state.connection = {
      status: "connected",
      provider: config.provider,
      models: info.models,
      account: info.account,
      model: info.model,
      reasoningEffort: info.reasoningEffort,
    };
    return emit();
  } catch (error) {
    client?.disconnect();
    if (generation !== connectionGeneration) throw error;
    state.connection = {
      status: "error",
      provider: config.provider,
      models: [],
      error: error instanceof Error ? error.message : String(error),
    };
    emit();
    throw error;
  }
}

async function request(method: string, params?: unknown): Promise<unknown> {
  if (isAvatarTool(method)) {
    return dispatchAvatarTool(
      method,
      z.record(z.string(), z.unknown()).parse(params ?? {}),
    );
  }
  switch (method) {
    case "avatarStudioBases": {
      // The three authored bases, for the live preview of the customizer.
      const out: Record<string, unknown> = {};
      for (const id of AVATAR_BASES) out[id] = JSON.parse(await readFile(join(resources, "avatar-engine", "examples", `${id}.json`), "utf8"));
      return out;
    }
    case "avatarPhotoPick": {
      // A photo of the person, kept only on this computer, sent to the connected AI to describe traits.
      const selection = await dialog.showOpenDialog(window!, { properties: ["openFile"], filters: [{ name: "Foto", extensions: ["png", "jpg", "jpeg", "webp"] }] });
      if (selection.canceled || !selection.filePaths[0]) return { canceled: true };
      const source = selection.filePaths[0];
      const info = await stat(source);
      if (info.size > 15 * 1024 * 1024) throw new Error("A foto precisa ter até 15 MB.");
      const ext = (extname(source).toLowerCase().replace(".jpeg", ".jpg").slice(1) || "jpg") as "jpg" | "png" | "webp";
      if (!["jpg", "png", "webp"].includes(ext)) throw new Error("Use uma foto JPG, PNG ou WEBP.");
      const id = `${randomUUID()}.${ext}`;
      const folder = join(userDir, "avatar-photos");
      await mkdir(folder, { recursive: true });
      // Downscaled copy (the AI only needs the face) and a small preview for the screen.
      const target = join(folder, id);
      await runProcess(ffmpegPath, ["-y", "-v", "error", "-i", source, "-vf", "scale='min(768,iw)':-2", ...(ext === "jpg" ? ["-q:v", "4"] : []), target]).catch(() => copyFile(source, target));
      const preview = `data:image/${ext === "jpg" ? "jpeg" : ext};base64,${(await readFile(target)).toString("base64")}`;
      return { id, preview };
    }
    case "avatarStudioSave": {
      // One click: compose the chosen layers, store it as a revision and make it the profile's avatar.
      const input = z.strictObject({
        profileId: z.string().max(64),
        name: z.string().trim().min(1).max(40),
        personality: z.string().trim().max(600).default(""),
        choice: z.strictObject({
          face: z.enum(AVATAR_BASES), hair: z.enum(Object.keys(HAIR_STYLES) as [HairStyle, ...HairStyle[]]), outfit: z.enum(AVATAR_BASES),
          accessory: z.enum(["none", "headphones", "glasses"]),
          skin: z.number().int().min(0).max(4),
          hairColor: z.string().regex(/^#[0-9a-f]{6}$/i), outfitColor: z.string().regex(/^#[0-9a-f]{6}$/i), accentColor: z.string().regex(/^#[0-9a-f]{6}$/i),
          top: z.enum(Object.keys(OUTFITS) as [Outfit, ...Outfit[]]).optional(),
          facial: z.enum(Object.keys(FACIAL_HAIR) as [FacialHair, ...FacialHair[]]).optional(),
          lashes: z.boolean().optional(),
          hat: z.enum(Object.keys(HATS) as [Hat, ...Hat[]]).optional(),
          pantsColor: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
        }),
      }).parse(params);
      const profile = await profileService.get(input.profileId);
      const bases = {} as Record<(typeof AVATAR_BASES)[number], unknown>;
      for (const id of AVATAR_BASES) bases[id] = JSON.parse(await readFile(join(resources, "avatar-engine", "examples", `${id}.json`), "utf8"));
      const slug = input.name.normalize("NFD").replace(/\p{M}/gu, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "avatar";
      const avatarId = `${/^[A-Za-z]/.test(slug) ? slug : "a-" + slug}-${Date.now().toString(36)}`;
      const created = await avatarService.createCandidate({ description: `${input.name}. ${input.personality}`.slice(0, 4000), package: composeAvatar(bases, input.choice, avatarId) });
      const selected = await avatarService.selectCandidate(avatarId, created.candidates[0].candidateId);
      const defaultAvatar = { avatarId, revision: selected.revision, hash: selected.hash };
      const updated = await profileService.update(input.profileId, {
        defaultAvatar,
        preferences: { ...profile.preferences, avatarStudio: { name: input.name, personality: input.personality, choice: JSON.stringify(input.choice) } },
      });
      return { profile: updated, avatar: defaultAvatar };
    }
    case "avatarCreatorCreateStarters": {
      const input = z
        .strictObject({
          avatarId: z.string().regex(/^[A-Za-z][A-Za-z0-9._-]{0,63}$/),
          description: z.string().trim().min(1).max(4096),
        })
        .parse(params);
      return createLocalAvatarStarters({
        service: avatarService,
        examplesDir: join(resources, "avatar-engine", "examples"),
        ...input,
      });
    }
    case "avatarCreatorGetRevision": {
      const { avatarId, revision } = z
        .strictObject({
          avatarId: z.string().regex(/^[A-Za-z][A-Za-z0-9._-]{0,63}$/),
          revision: z.number().int().positive(),
        })
        .parse(params);
      const loaded = await avatarStore.loadRevision(avatarId, revision);
      const metadata = z
        .strictObject({
          revisions: z.record(
            z.string(),
            z.strictObject({ candidateId: z.string() }).passthrough(),
          ),
        })
        .passthrough()
        .parse(await avatarStore.readMetadata(avatarId, "avatar-service"));
      const revisionState = metadata.revisions[String(revision)];
      if (!revisionState) throw new Error(`Revisão ${revision} não gerenciada.`);
      const candidate = await avatarService.getCandidate(
        avatarId,
        revisionState.candidateId,
      );
      return { ...loaded, package: loaded.avatar, revision, candidate };
    }
    case "avatarCreatorGetCandidate": {
      const { avatarId, candidateId } = z
        .strictObject({
          avatarId: z.string().regex(/^[A-Za-z][A-Za-z0-9._-]{0,63}$/),
          candidateId: z.string().regex(/^[A-Za-z][A-Za-z0-9._-]{0,63}$/),
        })
        .parse(params);
      return avatarService.getCandidate(avatarId, candidateId);
    }
    case "avatarCreatorListRevisions": {
      const { avatarId } = z
        .strictObject({
          avatarId: z.string().regex(/^[A-Za-z][A-Za-z0-9._-]{0,63}$/),
        })
        .parse(params);
      const metadata = await avatarStore.readMetadata(avatarId, "avatar-service");
      if (metadata === undefined) return [];
      const state = z
        .strictObject({
          candidates: z.record(
            z.string(),
            z
              .strictObject({
                hash: z.string().regex(/^[a-f0-9]{64}$/),
                manualApproved: z.boolean(),
                quality: z
                  .strictObject({ ok: z.boolean() })
                  .passthrough(),
              })
              .passthrough(),
          ),
          revisions: z.record(
            z.string(),
            z.strictObject({ candidateId: z.string() }).passthrough(),
          ),
        })
        .passthrough()
        .parse(metadata);
      return Object.entries(state.revisions)
        .map(([key, revision]) => {
          const candidate = state.candidates[revision.candidateId];
          if (!candidate) throw new Error("Revisão sem candidato gerenciado.");
          return {
            revision: Number(key),
            hash: candidate.hash,
            approved: candidate.manualApproved || candidate.quality.ok,
          };
        })
        .sort((left, right) => left.revision - right.revision);
    }
    case "avatarCreatorReadArtifact": {
      const { avatarId, revision, path } = z
        .strictObject({
          avatarId: z.string().regex(/^[A-Za-z][A-Za-z0-9._-]{0,63}$/),
          revision: z.number().int().positive(),
          path: z.string().min(1).max(4096),
        })
        .parse(params);
      const artifact = await avatarStore.readRevisionArtifact(
        avatarId,
        revision,
        path,
      );
      if (
        artifact.contents.length < 8 ||
        artifact.contents.length > 25 * 1024 * 1024 ||
        !artifact.contents
          .subarray(0, 8)
          .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      ) {
        throw new Error("O artefato de revisão deve ser um PNG válido.");
      }
      return {
        path: artifact.path,
        mimeType: "image/png" as const,
        dataUrl: `data:image/png;base64,${artifact.contents.toString("base64")}`,
      };
    }
    case "avatarCreatorRenderJobId": {
      const input = z
        .strictObject({
          avatarId: z.string().regex(/^[A-Za-z][A-Za-z0-9._-]{0,63}$/),
          revision: z.number().int().positive(),
          sheets: z
            .array(
              z.enum([
                "neutral",
                "silhouette",
                "grayscale",
                "backgrounds",
                "expressions",
                "mouths",
                "motion",
              ]),
            )
            .min(1)
            .max(7),
        })
        .parse(params);
      return avatarRenderJobId(input);
    }
    case "runChatCommand":
      return runChatCommand(params);
    case "setAppearance": {
      appearance = appearanceSchema.parse(params);
      applyWindowAppearance();
      const serialized = JSON.stringify(appearance);
      appearanceSave = appearanceSave
        .catch(() => {})
        .then(async () => {
          await writeFile(join(userDir, "appearance.json.partial"), serialized);
          await rename(
            join(userDir, "appearance.json.partial"),
            join(userDir, "appearance.json"),
          );
        });
      await appearanceSave;
      return { ...appearance };
    }
    case "getState":
      state.packages = await packages.list();
      return emit();
    case "getVoiceSettings":
      return studio.voiceSettings();
    case "setVoiceKey": {
      const { provider, key } = z
        .object({
          provider: z.enum(["elevenlabs", "openai"]),
          key: z.string().max(500).optional(),
        })
        .parse(params);
      return studio.setVoiceKey(provider, key);
    }
    case "setVoicePreferences":
      return studio.setVoicePreferences(params);
    case "listVoices":
      return studio.listVoices(
        z
          .object({
            provider: z
              .enum(["elevenlabs", "openai", "kokoro", "local"])
              .optional(),
          })
          .parse(params ?? {}).provider,
      );
    case "listFormats":
    case "list_formats":
      return studio.listFormats();
    case "create_film":
      return filmStudio.create(params as Record<string, unknown>);
    case "film_voiceover":
      return filmStudio.voiceover(params as Record<string, unknown>);
    case "compose_music":
      return filmStudio.composeMusic(params as Record<string, unknown>);
    case "film_sfx":
      return filmStudio.soundEffects(params as Record<string, unknown>);
    case "film_shot_effects":
      return filmStudio.shotEffects(params as Record<string, unknown>);
    case "write_film_file":
      return filmStudio.write(params as Record<string, unknown>);
    case "read_film_file":
      return filmStudio.read(params as Record<string, unknown>);
    case "film_stills":
      return filmStudio.stills(params as Record<string, unknown>);
    case "film_check":
      return filmStudio.check(params as Record<string, unknown>);
    case "film_review":
      return filmStudio.review(params as Record<string, unknown>);
    case "get_format_guide":
      return studio.getFormatGuide(params as Record<string, unknown>);
    case "render_film":
      return filmStudio.render(params as Record<string, unknown>);
    case "getInstagramAnalytics":
      return publisher.analytics(params);
    case "getPublishSettings":
      return publisher.settings();
    case "setComposioKey": {
      const { key } = z
        .object({ key: z.string().max(500).optional() })
        .parse(params ?? {});
      return publisher.setKey(key);
    }
    case "refreshInstagram":
      return publisher.refresh();
    case "connectInstagram": {
      const link = await publisher.connectInstagram();
      await shell.openExternal(link.url);
      return link;
    }
    case "openHelpLink": {
      const { url } = z
        .object({ url: z.enum(["https://app.composio.dev", "https://platform.composio.dev", "https://help.instagram.com/502981923235522"]) })
        .parse(params);
      await shell.openExternal(url);
      return { ok: true };
    }
    case "setDefaultInstagram":
      return publisher.setDefault(
        z.object({ id: z.string().max(100) }).parse(params).id,
      );
    case "listVideos":
      return { videos: await publisher.videos() };
    case "openInstagramPost": {
      const { permalink } = z.object({ permalink: z.string().url().max(500) }).parse(params);
      const url = new URL(permalink);
      if (url.protocol !== "https:" || !["instagram.com", "www.instagram.com"].includes(url.hostname)
        || !/^\/(reel|p)\/[A-Za-z0-9_-]+\/?$/.test(url.pathname) || url.username || url.password)
        throw new Error("Link da publicação inválido.");
      await shell.openExternal(url.href);
      return { opened: true };
    }
    case "mcpSetup": {
      // Use Videosell from an external agent: the bridge runs on this app's own executable (no Node needed).
      const bridge = app.isPackaged
        ? join(process.resourcesPath, "tools", "cutroom-claude-desktop-bridge.cjs")
        : join(app.getAppPath(), "tools", "cutroom-claude-desktop-bridge.cjs");
      const env: Record<string, string> = { ELECTRON_RUN_AS_NODE: "1", ...(process.env.CUTROOM_USER_DATA ? { CUTROOM_USER_DATA: userDir } : {}) };
      const server = { command: process.execPath, args: [bridge], env };
      const toml = (v: string) => JSON.stringify(v);
      return {
        server,
        claude: JSON.stringify({ mcpServers: { videosell: server } }, null, 2),
        codex: `[mcp_servers.videosell]
command = ${toml(server.command)}
args = [${toml(bridge)}]
env = { ${Object.entries(env).map(([k, v]) => `${k} = ${toml(v)}`).join(", ")} }
`,
        claudeCode: `claude mcp add videosell ${Object.entries(env).map(([k, v]) => `-e ${k}=${v}`).join(" ")} -- "${server.command}" "${bridge}"`,
      };
    }
    case "previewVoiceLine": {
      // Spec 5 C: "Ouvir" — a sample line in the character's voice.
      const v = z.object({ text: z.string().trim().min(1).max(200), provider: z.enum(["elevenlabs", "openai", "kokoro", "local"]).optional(), voice: z.string().max(200).optional() }).strict().parse(params);
      const voiced = await studio.synthesize(v);
      if (!voiced) return { status: "generating" };
      const resolved = await realpath(voiced.file);
      allowedFiles.add(resolved);
      const url = new URL("cutroom://media");
      url.searchParams.set("path", resolved);
      return { status: "done", url: url.href };
    }
    case "previewExportedVideo": {
      const { path } = z.object({ path: z.string().min(1).max(2000) }).parse(params);
      if (!(await publisher.videos()).some((video) => video.path === path))
        throw new Error("Escolha um MP4 da biblioteca do Videosell.");
      const resolved = await realpath(path);
      const folder = await realpath(dirname(path));
      if (dirname(resolved) !== folder || extname(resolved).toLowerCase() !== ".mp4")
        throw new Error("O arquivo está fora da biblioteca de vídeos.");
      allowedFiles.add(resolved);
      const url = new URL("cutroom://media");
      url.searchParams.set("path", resolved);
      return { url: url.href };
    }
    case "publishReel":
      return publisher.publish(params);
    case "scheduleReel":
      return publisher.schedule(params);
    case "scheduleReelSeries":
      return publisher.scheduleSeries(params);
    case "cancelScheduledReel":
      return publisher.cancelScheduled(
        z.object({ id: z.string().max(40) }).parse(params).id,
      );
    case "seriesList":
      return seriesStore.list(z.object({ profileId: z.string().max(64) }).parse(params).profileId);
    case "seriesGet": {
      const r = seriesRef.parse(params);
      return seriesStore.get(r.profileId, r.seriesId);
    }
    case "seriesCreate": {
      const { profileId, ...rest } = z.object({ profileId: z.string().max(64) }).passthrough().parse(params);
      return seriesStore.create(profileId, rest);
    }
    case "seriesUpdate": {
      const { profileId, seriesId, ...rest } = seriesRef.passthrough().parse(params);
      return seriesStore.update(profileId, seriesId, rest);
    }
    case "seriesDelete": {
      const r = seriesRef.extend({ confirm: z.literal(true) }).parse(params);
      return seriesStore.remove(r.profileId, r.seriesId, r.confirm);
    }
    case "characterUpsert": {
      const r = seriesRef.extend({ character: z.unknown() }).parse(params);
      return seriesStore.upsertCharacter(r.profileId, r.seriesId, r.character);
    }
    case "episodeCreate": {
      const r = seriesRef.extend({ title: z.string(), idea: z.string().optional() }).parse(params);
      return seriesStore.createEpisode(r.profileId, r.seriesId, { title: r.title, idea: r.idea ?? "" });
    }
    case "episodeUpdate": {
      const { profileId, seriesId, number, ...rest } = seriesRef.extend({ number: z.number().int().min(1) }).passthrough().parse(params);
      return seriesStore.updateEpisode(profileId, seriesId, number, rest);
    }
    case "episodeBrief": {
      const r = seriesRef.extend({ number: z.number().int().min(1), idea: z.string().max(300).optional() }).parse(params);
      const { series, episodes } = await seriesStore.get(r.profileId, r.seriesId);
      const ep = episodes.find((e) => e.number === r.number);
      return { brief: episodeBrief(series, episodes, r.number, r.idea ?? ep?.idea ?? ep?.title ?? "") };
    }
    case "episodeGenerate":
      return generateEpisode(params);
    case "previewReelPilot":
      return publisher.previewPilot(params);
    case "setReelPilot":
      return publisher.setPilot(params);
    case "addToReelPilot":
      return publisher.addToPilot(params);
    case "updateScheduledReel":
      return publisher.updateScheduled(params);
    case "reorderScheduledReels":
      return publisher.reorderScheduled(params);
    case "skipReelDay":
      return publisher.skipDay(params);
    case "getCreationPilot":
      return readCreationPilot(userDir, z.object({ profileId: z.string().max(64) }).parse(params).profileId);
    case "saveCreationPilot": {
      const a = z.object({ profileId: z.string().max(64), pilot: z.unknown() }).parse(params);
      return writeCreationPilot(userDir, a.profileId, a.pilot);
    }
    case "publishLateReel":
      return publisher.publishLate(
        z.object({ id: z.string().max(40) }).parse(params).id,
      );
    case "listFilms":
      return filmStudio.list();
    case "openFilmFolder": {
      const { id } = z
        .object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/) })
        .parse(params);
      await shell.openPath(
        join(app.getPath("videos"), "CutRoom", "filmes", id),
      );
      return { ok: true };
    }
    case "latestFilmRender": {
      // Newest MP4 rendered from this film (Videos/CutRoom/<slug>-<date>.mp4), playable in the Studio.
      const { id } = z
        .object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/) })
        .parse(params);
      const folder = join(app.getPath("videos"), "CutRoom");
      const films = (await filmStudio.list()).films;
      const film = films.find((f) => f.id === id);
      if (!film) throw new Error("Filme não encontrado.");
      const prefix = film.name
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 60);
      const names = (await readdir(folder).catch(() => [] as string[])).filter(
        (n) =>
          n.startsWith(`${prefix}-`) &&
          n.endsWith(".mp4") &&
          !n.includes(".partial"),
      );
      if (!names.length) return { path: null };
      names.sort();
      const path = await realpath(join(folder, names[names.length - 1]));
      allowedFiles.add(path);
      return { path };
    }
    case "renderFilm":
      return filmStudio.render({
        film: z.object({ id: z.string() }).parse(params).id,
      });
    case "revealVideo": {
      const { path } = z.object({ path: z.string() }).parse(params);
      const base = resolve(join(app.getPath("videos"), "CutRoom"));
      if (!resolve(path).startsWith(base))
        throw new Error("O vídeo precisa estar em Vídeos/CutRoom.");
      shell.showItemInFolder(resolve(path));
      return { ok: true };
    }
    case "channelTool": {
      // The Canais screen: read channels and episodes, create a channel from a template.
      const { name, args } = z.object({ name: z.enum(UI_CHANNEL_TOOLS), args: z.record(z.string(), z.unknown()) }).parse(params);
      return dispatchChannelTool(name, args);
    }
    case "channelMedia": {
      const { path } = await channelFile(params);
      if (!path) throw new Error("Informe o arquivo.");
      allowedFiles.add(path);
      const url = new URL("cutroom://media");
      url.searchParams.set("path", path);
      return { url: url.href };
    }
    case "channelReveal": {
      const { dir, path } = await channelFile(params);
      if (path) shell.showItemInFolder(path);
      else await shell.openPath(dir);
      return { ok: true };
    }
    case "installAgentSkill":
      return {
        files: await installSkill(app.getPath("home"), app.getVersion()),
      };
    case "profileList":
      return dispatchProfileTool("profile_list", {});
    case "profileGetActive":
      return profileService.getActive();
    case "profileListProjects":
      return dispatchProfileTool(
        "profile_list_projects",
        params as Record<string, unknown>,
      );
    case "profileLinkProject": {
      const input = z.object({ profileId: z.string(), projectId: z.string() }).strict().parse(params);
      await profileService.linkProject(input.profileId, input.projectId);
      return { ok: true };
    }
    case "profileGet":
      return dispatchProfileTool("profile_get", params as Record<string, unknown>);
    case "profileCreate":
      return dispatchProfileTool("profile_create", params as Record<string, unknown>);
    case "attachBrandProof": {
      const { profileId, proofId, film } = z.object({
        profileId: z.string(), proofId: z.string().uuid(), film: z.string().max(120),
      }).strict().parse(params);
      await profileService.get(profileId);
      const asset = await new BrandProofStore(userDir).asset(profileId, proofId);
      return { frames: await filmStudio.proofAsset(film, proofId, asset.path) };
    }
    case "pickReference": {
      const selection = await dialog.showOpenDialog(window!, {
        properties: ["openFile"],
        filters: [{ name: "Vídeo de referência", extensions: ["mp4", "mov", "webm", "m4v"] }],
      });
      return selection.canceled ? null : { path: selection.filePaths[0] };
    }
    case "analyzeReference": {
      const r = await referenceAnalysis(params as Record<string, unknown>);
      return { summary: blueprintSummary(r), style: referenceStyle(r), images: r.images };
    }
    case "listBrandProofs": {
      const { profileId } = z.object({ profileId: z.string() }).strict().parse(params);
      await profileService.get(profileId);
      return new BrandProofStore(userDir).list(profileId);
    }
    case "addBrandProof": {
      // Kept for older callers: one item, optional file picked in a dialog.
      const { profileId, attach, ...proof } = z.object({
        profileId: z.string(), attach: z.boolean(), title: z.string().trim().min(1).max(120),
        description: z.string().trim().max(500).default(""),
        kind: z.enum(BRAND_KINDS),
        confirmed: z.literal(true).optional(),
      }).strict().parse(params);
      await profileService.get(profileId);
      let source: string | undefined;
      if (attach) {
        const selection = await dialog.showOpenDialog(window!, { properties: ["openFile"], filters: [{ name: "Imagem ou vídeo", extensions: ["png", "jpg", "jpeg", "webp", "mp4"] }] });
        if (selection.canceled) return null;
        source = selection.filePaths[0];
      }
      const { confirmed: _confirmed, ...metadata } = proof;
      return new BrandProofStore(userDir).add(profileId, metadata, source);
    }
    case "addBrandFiles": {
      // Brand library: pick several files at once; titles come from the file names.
      const { profileId, kind } = z.object({ profileId: z.string(), kind: z.enum(BRAND_KINDS) }).strict().parse(params);
      await profileService.get(profileId);
      const images = ["png", "jpg", "jpeg", "webp"];
      const selection = await dialog.showOpenDialog(window!, {
        properties: ["openFile", "multiSelections"],
        filters: [{ name: kind === "recording" ? "Vídeo MP4" : kind === "result" || kind === "testimonial" ? "Imagem ou vídeo" : "Imagem", extensions: kind === "recording" ? ["mp4"] : kind === "result" || kind === "testimonial" ? [...images, "mp4"] : images }],
      });
      if (selection.canceled) return [];
      const store = new BrandProofStore(userDir);
      const added = [];
      for (const file of selection.filePaths.slice(0, 40)) added.push(await store.add(profileId, { kind }, file));
      return added;
    }
    case "updateBrandItem": {
      const { profileId, id, ...patch } = z.object({ profileId: z.string(), id: z.string().uuid(), title: z.string().trim().min(1).max(120).optional(), description: z.string().max(500).optional(), kind: z.enum(BRAND_KINDS).optional() }).strict().parse(params);
      await profileService.get(profileId);
      return new BrandProofStore(userDir).update(profileId, id, patch);
    }
    case "removeBrandItem": {
      const { profileId, id } = z.object({ profileId: z.string(), id: z.string().uuid() }).strict().parse(params);
      await profileService.get(profileId);
      return new BrandProofStore(userDir).remove(profileId, id);
    }
    case "videoThumb": {
      // A real cover image for exported videos (one JPG per file version, cached): fast and always shows.
      const { path } = z.object({ path: z.string().min(1).max(2000) }).parse(params);
      if (!(await publisher.videos()).some((video) => video.path === path)) throw new Error("Vídeo fora da biblioteca.");
      const info = await stat(path);
      const dir = join(userDir, "thumbs");
      await mkdir(dir, { recursive: true });
      const out = join(dir, createHash("sha1").update(`${path}|${info.mtimeMs}|${info.size}`).digest("hex") + ".jpg");
      if (!(await stat(out).then(() => true, () => false)))
        await runProcess(ffmpegPath, ["-v", "error", "-y", "-ss", "1.2", "-i", path, "-frames:v", "1", "-vf", "scale=360:-2", "-q:v", "4", out]);
      allowedFiles.add(await realpath(out));
      const url = new URL("cutroom://media");
      url.searchParams.set("path", await realpath(out));
      return { url: url.href };
    }
    case "brandItemPreview": {
      const { profileId, id } = z.object({ profileId: z.string(), id: z.string().uuid() }).strict().parse(params);
      const { path } = await new BrandProofStore(userDir).asset(profileId, id);
      const resolved = await realpath(path);
      allowedFiles.add(resolved);
      const url = new URL("cutroom://media");
      url.searchParams.set("path", resolved);
      return { url: url.href };
    }
    case "brandRules": {
      const { profileId } = z.object({ profileId: z.string() }).strict().parse(params);
      return { rules: await new BrandProofStore(userDir).rules(profileId) };
    }
    case "setBrandRules": {
      const { profileId, rules } = z.object({ profileId: z.string(), rules: z.array(z.string().max(300)).max(30) }).strict().parse(params);
      await profileService.get(profileId);
      return { rules: await new BrandProofStore(userDir).setRules(profileId, rules) };
    }
    case "readProductPage":
      return readProductPage(z.object({ url: z.string().trim().min(1).max(2000) }).strict().parse(params).url);
    case "profileUpdate":
      return dispatchProfileTool("profile_update", params as Record<string, unknown>);
    case "profileDuplicate":
      return dispatchProfileTool("profile_duplicate", params as Record<string, unknown>);
    case "profileSelect":
      return dispatchProfileTool("profile_select", params as Record<string, unknown>);
    case "profileDelete":
      return dispatchProfileTool(
        "profile_delete",
        params as Record<string, unknown>,
        { id: "ui", authorizeProfileDelete: true },
      );
    case "getBrand":
      return { brand: (await brandStore.get()) ?? null };
    case "saveBrand":
      return { brand: await brandStore.set(params) };
    case "carrossellProfiles":
      return carrossellProfiles();
    case "previewCarrossellBrand": {
      const { profileId } = z.object({ profileId: z.string().min(1).max(100) }).strict().parse(params);
      return { brand: await importCarrossellBrand(profileId) };
    }
    case "importCarrossellBrand": {
      const { profileId } = z
        .object({ profileId: z.string().max(100).optional() })
        .parse(params ?? {});
      return {
        brand: await brandStore.set(await importCarrossellBrand(profileId)),
      };
    }
    case "dismissOnboarding":
      state.onboarding = {
        dismissed: true,
        transcriptionReady: !!state.onboarding?.transcriptionReady,
      };
      await writeFile(
        join(userDir, "preferences.json.partial"),
        JSON.stringify({ onboardingDismissed: true }),
      );
      await rename(
        join(userDir, "preferences.json.partial"),
        join(userDir, "preferences.json"),
      );
      return emit();
    case "importMedia": {
      const result = await dialog.showOpenDialog(window!, {
        title: "Importar vídeo",
        properties: ["openFile", "multiSelections"],
        filters: [
          {
            name: "Vídeos",
            extensions: ["mp4", "mov", "mkv", "webm", "avi", "m4v", "mts"],
          },
        ],
      });
      return result.canceled
        ? emit()
        : importPaths({ paths: result.filePaths });
    }
    case "importPaths":
      return importPaths(params);
    case "newProject":
      idle();
      state.project = createProject();
      state.projectPath = undefined;
      state.messages = [];
      state.jobs = [];
      state.activities = [];
      past = [];
      future = [];
      ++connectionGeneration;
      codex?.disconnect();
      codex = undefined;
      state.connection = { status: "disconnected", models: [] };
      await allowProjectFiles();
      return emit();
    case "saveProject": {
      let path = state.projectPath;
      if (!path) {
        const result = await dialog.showSaveDialog(window!, {
          defaultPath: `${state.project.name}.cutroom.json`,
          filters: [{ name: "Projeto Videosell", extensions: ["cutroom.json"] }],
        });
        if (result.canceled || !result.filePath) return emit();
        path = result.filePath;
      }
      await writeFile(
        `${path}.partial`,
        JSON.stringify({ ...state.project, chat: state.messages }, null, 2),
      );
      await rename(`${path}.partial`, path);
      state.projectPath = path;
      return emit();
    }
    case "openProject": {
      idle();
      const result = await dialog.showOpenDialog(window!, {
        filters: [{ name: "Projeto Videosell", extensions: ["json"] }],
        properties: ["openFile"],
      });
      if (result.canceled) return emit();
      const info = await stat(result.filePaths[0]);
      if (info.size > 25_000_000)
        throw new Error("Arquivo de projeto muito grande.");
      const parsed = JSON.parse(await readFile(result.filePaths[0], "utf8"));
      const chat = z
        .array(
          z.object({
            id: z.string(),
            role: z.enum(["user", "assistant", "system"]),
            text: z.string().max(250_000),
            createdAt: z.string(),
          }),
        )
        .max(2000)
        .parse(parsed.chat || []);
      delete parsed.chat;
      const project = validateProject(parsed);
      for (const media of project.media) await access(media.path);
      ++connectionGeneration;
      codex?.disconnect();
      codex = undefined;
      state.connection = { status: "disconnected", models: [] };
      state.project = project;
      state.messages = chat;
      state.jobs = [];
      state.activities = [];
      state.projectPath = result.filePaths[0];
      past = [];
      future = [];
      await allowProjectFiles();
      return emit();
    }
    case "executeCommand":
      if (state.busy) throw new Error("Aguarde a operação atual.");
      return executeCommand(params);
    case "undo":
      if (state.busy) throw new Error("Aguarde a operação atual.");
      if (past.length) {
        future.push(structuredClone(state.project));
        state.project = past.pop()!;
      }
      return emit();
    case "redo":
      if (state.busy) throw new Error("Aguarde a operação atual.");
      if (future.length) {
        past.push(structuredClone(state.project));
        state.project = future.pop()!;
      }
      return emit();
    case "connectAgent":
    case "connectCodex":
      return connectCodex(params);
    case "disconnectAgent":
    case "disconnectCodex":
      ++connectionGeneration;
      await codex?.interrupt();
      codex?.disconnect();
      codex = undefined;
      state.connection = { status: "disconnected", models: [] };
      return emit();
    case "sendChat": {
      const { text, displayText, model, reasoningEffort, images } = z
        .object({
          text: z.string().trim().min(1).max(25_000),
          displayText: z.string().max(2000).optional(),
          /** Photos picked with avatarPhotoPick (ids, never paths). */
          images: z.array(z.string().regex(/^[a-f0-9-]{36}\.(?:jpg|png|webp)$/)).max(2).optional(),
          model: z.string().max(200).optional(),
          reasoningEffort: z
            .enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"])
            .optional(),
        })
        .parse(params);
      if (!codex || state.connection.status !== "connected")
        throw new Error("Conecte uma IA antes de enviar.");
      if (state.busy || chatBusy)
        throw new Error("Aguarde ou cancele a operação atual.");
      chatBusy = true;
      message("user", displayText || text);
      message("assistant", "");
      try {
        if (images?.length && !(codex instanceof CodexClient))
          throw new Error("Ler uma foto precisa do ChatGPT (Codex) conectado. Conecte em Inteligência artificial.");
        await codex.send(text, model, reasoningEffort, images?.map((id) => join(userDir, "avatar-photos", id)));
        if (model) state.connection.model = model;
      } catch (error) {
        message(
          "system",
          error instanceof Error ? error.message : String(error),
        );
        throw error;
      } finally {
        chatBusy = false;
        emit();
      }
      return emit();
    }
    case "cancelChat":
      for (const controller of controllers.values()) controller.abort();
      await codex?.interrupt();
      return emit();
    case "transcribe":
      idle();
      return transcribe(true);
    case "exportVideo":
      idle();
      await exportVideo();
      return emit();
    case "installPackage": {
      idle();
      const { id } = z.object({ id: z.string() }).parse(params);
      state.packages = (await packages.list()).map((item) =>
        item.id === id ? { ...item, status: "installing" } : item,
      );
      emit();
      try {
        await job(
          "package",
          `Instalando ${state.packages.find((p) => p.id === id)?.name ?? "pacote"}…`,
          (signal, progress) => packages.install(id, progress, signal),
        );
      } catch (error) {
        state.packages = (await packages.list()).map((item) =>
          item.id === id
            ? {
                ...item,
                status: "error",
                error: error instanceof Error ? error.message : String(error),
              }
            : item,
        );
        emit();
        throw error;
      }
      state.packages = await packages.list();
      return emit();
    }
    case "getMotionPreview": {
      const { id } = z.object({ id: z.string() }).parse(params);
      const scene = state.project.motions?.find((s) => s.id === id);
      if (!scene) throw new Error("Animação não encontrada.");
      const assets = await motionAssets();
      const key = motionCacheKey(scene, state.project.settings, assets);
      if (!motionDocuments.has(key)) {
        const html = await motionDocument(
          scene,
          state.project.settings,
          resources,
          true,
          assets,
        );
        if (motionDocuments.size >= 100)
          motionDocuments.delete(motionDocuments.keys().next().value!);
        motionDocuments.set(key, html);
      }
      return { url: `cutroom-motion://scene/${key}` };
    }
    case "repairPreview": {
      const { id } = z.object({ id: z.string() }).parse(params);
      const original = state.project.media.find((m) => m.id === id);
      if (!original) throw new Error("Arquivo não encontrado.");
      await job(
        "preview",
        "Preparando uma prévia compatível…",
        async (signal) => {
          const prepared = await probeMedia(original.path, cacheDir, {
            signal,
            forceProxy: true,
          });
          state.project = {
            ...state.project,
            media: state.project.media.map((m) =>
              m.id === id ? { ...m, proxy: prepared.proxy } : m,
            ),
          };
          await allowProjectFiles();
          emit();
        },
      );
      return emit();
    }
    case "cancelJob": {
      const { id } = z.object({ id: z.string() }).parse(params);
      controllers.get(id)?.abort();
      return emit();
    }
    case "revealFile": {
      const { path } = z.object({ path: z.string() }).parse(params);
      const actual = await realpath(path);
      if (!allowedFiles.has(actual))
        throw new Error("Arquivo não pertence ao projeto.");
      shell.showItemInFolder(actual);
      return emit();
    }
    default:
      throw new Error("Operação desconhecida.");
  }
}

// One CutRoom per profile: a scheduled launch while the app is open hands over to the open window
// (which publishes), so a Reel can never be posted twice by two processes.
if (!app.requestSingleInstanceLock()) app.quit();
app.on("second-instance", (_event, argv) => {
  if (window && !window.isDestroyed()) {
    if (window.isMinimized()) window.restore();
    if (!argv.includes(SCHEDULE_FLAG)) window.focus();
  }
  if (argv.includes(SCHEDULE_FLAG))
    void publisher?.runDue().then((r) => { notifyReels(r); emit(); }, () => undefined);
});
app.whenReady().then(async () => {
  userDir = process.env.CUTROOM_USER_DATA || app.getPath("userData");
  try {
    appearance = appearanceSchema.parse(
      JSON.parse(await readFile(join(userDir, "appearance.json"), "utf8")),
    );
  } catch {
    /* First launch uses graphite. */
  }
  nativeTheme.themeSource = appearance.mode;
  cacheDir = join(userDir, "cache");
  await mkdir(cacheDir, { recursive: true });
  await mkdir(join(userDir, "agent-workspace"), { recursive: true });
  packages = new PackageManager(join(userDir, "packages"), resources);
  brandStore = new BrandStore(userDir);
  profileService = new ProfileService({ store: new ProfileStore(userDir) });
  dispatchProfileTool = createProfileToolDispatcher(profileService);
  studio = new Studio({
    project: () => state.project,
    command: async (command) => {
      await executeCommand(command);
    },
    job: (kind, label, run) => job(kind, label, run),
    allowFile: async (path) => {
      allowedFiles.add(await realpath(path));
    },
    cacheDir,
    userDir,
    secrets: (secretStore = new SecretStore(userDir, safeStorage)),
    brand: brandStore,
    transcribeFile: (media, signal, progress) =>
      packages.transcribe(media, cacheDir, progress, signal),
    exportTo: (project, output, signal, progress) =>
      renderAndExport(project, output, signal, progress),
    kokoroSpeech: (text, voice, signal) =>
      packages.kokoroSpeak(text, voice, join(cacheDir, "voice"), signal),
    kokoroReady: () => packages.kokoroInstalled(),
    ...(["win32", "darwin"].includes(process.platform)
      ? {
          localSpeech: async (
            text: string,
            voice: string | undefined,
            signal: AbortSignal,
          ) => {
            const dir = join(cacheDir, "voice");
            await mkdir(dir, { recursive: true });
            return localSpeech(text, voice, signal, dir, (path) =>
              probeAudio(path, signal),
            );
          },
          localVoices,
        }
      : {}),
  });
  const osScheduler = new OsReelScheduler(
    process.execPath,
    app.isPackaged ? [SCHEDULE_FLAG] : [app.getAppPath(), SCHEDULE_FLAG],
  );
  publisher = new Publisher({
    secrets: secretStore,
    userDir,
    videosDir: join(app.getPath("videos"), "CutRoom"),
    job: (kind, label, run) => job(kind, label, run),
    os: osScheduler,
  });
  try {
    const schedulerStateFile = join(userDir, "os-scheduler.json");
    let lastExe: string | undefined;
    try {
      lastExe = JSON.parse(await readFile(schedulerStateFile, "utf8")).exe;
    } catch {
      // First run with the persisted executable path.
    }
    if (lastExe !== process.execPath) {
      let entries: Pick<ScheduledReel, "id" | "at" | "status">[] = [];
      try {
        entries = JSON.parse(await readFile(join(userDir, "publish.json"), "utf8")).scheduled ?? [];
      } catch {
        // A user without scheduled reels has nothing to resync.
      }
      const resync = await resyncOsSchedule(entries, osScheduler, lastExe, process.execPath);
      for (const failure of resync.failures)
        console.warn(`Não foi possível atualizar a tarefa agendada ${failure.id}: ${failure.error}`);
      await writeFile(`${schedulerStateFile}.partial`, JSON.stringify({ exe: process.execPath }, null, 2), "utf8");
      await rename(`${schedulerStateFile}.partial`, schedulerStateFile);
    }
  } catch (error) {
    console.warn("Não foi possível sincronizar as tarefas agendadas com o executável atual:", (error as Error).message);
  }
  // Reels autopilot: due posts go out every minute while CutRoom is open (and right away when the
  // operating system opened it for a scheduled post).
  setInterval(
    () =>
      void publisher.runDue().then(
        (r) => r.length && (notifyReels(r), emit()),
        () => undefined,
      ),
    60_000,
  );
  setTimeout(
    () =>
      void publisher.runDue().then(
        (r) => r.length && (notifyReels(r), emit()),
        () => undefined,
      ),
    process.argv.includes(SCHEDULE_FLAG) ? 8_000 : 30_000,
  );
  seriesStore = new SeriesStore(userDir);
  setupChannelStudio();
  avatarStore = new AvatarStore(join(userDir, "avatars"));
  filmStudio = new FilmStudio(
    {
      films: new Films(
        join(app.getPath("videos"), "CutRoom", "filmes"),
        join(resources, "film-kit"),
        createRequire(import.meta.url).resolve("gsap/dist/gsap.min.js"),
      ),
      avatarStore,
      avatarEngineDir: join(resources, "avatar-engine"),
      brand: brandStore,
      videosDir: join(app.getPath("videos"), "CutRoom"),
      runner: async () => {
        if (!(await motionPackageInfo(packages.root)).installed)
          throw new Error(
            "Instale Efeitos e animações na aba Pacotes do Videosell: os filmes usam esse renderizador.",
          );
        return {
          worker: join(here, "render-motion.js"),
          browser: process.env.CHROME_PATH || motionBrowser(packages.root),
        };
      },
      job: (kind, label, run) => job(kind, label, run),
    },
    studio,
  );
  avatarService = new AvatarService({
    store: avatarStore,
    renderer: renderAvatarRevision,
  });
  const avatarVision = new AvatarVision({
    store: avatarStore,
    provider: (providerId) =>
      codex instanceof ApiAgentClient
        ? codex.avatarVisionProvider(providerId)
        : undefined,
  });
  dispatchAvatarTool = createAvatarToolDispatcher({
    service: avatarService,
    store: avatarStore,
    vision: avatarVision,
    render: {
      engineDir: join(resources, "avatar-engine"),
      runner: async () => {
        if (!(await motionPackageInfo(packages.root)).installed)
          throw new Error(
            "Instale Efeitos e animações na aba Pacotes do Videosell: os avatares usam esse renderizador.",
          );
        return {
          worker: join(here, "render-motion.js"),
          browser: process.env.CHROME_PATH || motionBrowser(packages.root),
        };
      },
    },
  });
  state.packages = await packages.list();
  try {
    const preferences = JSON.parse(
      await readFile(join(userDir, "preferences.json"), "utf8"),
    );
    state.onboarding = {
      dismissed: preferences.onboardingDismissed === true,
      transcriptionReady: false,
    };
  } catch {
    /* A new installation shows the welcome guidance. */
  }
  protocol.handle("cutroom", async (req) => {
    try {
      const url = new URL(req.url);
      if (url.hostname !== "media")
        return new Response("Not found", { status: 404 });
      const path = await realpath(url.searchParams.get("path") || "");
      if (!allowedFiles.has(path))
        return new Response("Forbidden", { status: 403 });
      const size = (await stat(path)).size;
      const range = req.headers.get("range");
      const match = range?.match(/^bytes=(\d+)-(\d*)$/);
      const start = match ? Number(match[1]) : 0;
      const end = match?.[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
      if (start > end || start < 0 || end >= size)
        return new Response(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${size}` },
        });
      const mime =
        (
          {
            ".mp4": "video/mp4",
            ".mov": "video/quicktime",
            ".webm": "video/webm",
            ".jpg": "image/jpeg",
            ".png": "image/png",
            ".mp3": "audio/mpeg",
            ".wav": "audio/wav",
            ".m4a": "audio/mp4",
            ".aac": "audio/aac",
            ".ogg": "audio/ogg",
            ".opus": "audio/ogg",
            ".flac": "audio/flac",
          } as Record<string, string>
        )[extname(path).toLowerCase()] || "application/octet-stream";
      const headers: Record<string, string> = {
        "Content-Type": mime,
        "Content-Length": String(end - start + 1),
        "Accept-Ranges": "bytes",
      };
      if (match) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
      return new Response(
        Readable.toWeb(
          createReadStream(path, { start, end }),
        ) as ReadableStream<Uint8Array>,
        { status: match ? 206 : 200, headers },
      );
    } catch {
      return new Response("Not found", { status: 404 });
    }
  });
  protocol.handle("cutroom-motion", (req) => {
    const url = new URL(req.url);
    const html =
      url.hostname === "scene"
        ? motionDocuments.get(url.pathname.slice(1))
        : undefined;
    return new Response(html ?? "Not found", {
      status: html ? 200 : 404,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  });
  window = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 1050,
    minHeight: 700,
    backgroundColor: appearance.background,
    title: "Videosell",
    icon: join(resources, "branding", "icon-256.png"),
    autoHideMenuBar: true,
    ...(process.platform === "win32"
      ? {
          titleBarStyle: "hidden" as const,
          titleBarOverlay: {
            color: appearance.background,
            symbolColor: appearance.foreground,
            height: 40,
          },
        }
      : {}),
    webPreferences: {
      preload: join(here, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, url) => {
    if (url !== window?.webContents.getURL()) event.preventDefault();
  });
  ipcMain.handle("editor:request", (event, method, params) => {
    if (
      event.sender !== window?.webContents ||
      event.senderFrame !== window.webContents.mainFrame
    )
      throw new Error("Origem não autorizada.");
    if (typeof method !== "string") throw new Error("Operação inválida.");
    return request(method, params);
  });
  if (process.env.ELECTRON_RENDERER_URL)
    await window.loadURL(process.env.ELECTRON_RENDERER_URL);
  else await window.loadFile(join(here, "../dist/index.html"));
  startWindowsAutoUpdate(window);
  startMacUpdateNotice(window);

  desktopMcp = new DesktopMcpServer(executeDesktopMcpTool, userDir);
  await desktopMcp.start().catch((err) => {
    console.error("Falha ao iniciar servidor Desktop MCP do Videosell:", err);
  });
});
app.on("before-quit", () => {
  desktopMcp?.close();
  codex?.disconnect();
  for (const controller of controllers.values()) controller.abort();
});
app.on("window-all-closed", () => app.quit());
