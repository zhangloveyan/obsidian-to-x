import { addIcon, MarkdownView, Notice, Plugin, TFile } from 'obsidian';
import { DEFAULT_SETTINGS, PublisherSettingTab } from './settings';
import type { PublisherSettings } from './settings';
import { ArticlePreview, PREVIEW_TYPE, openPreview } from './ui/preview';
import { DraftModal } from './ui/draft-modal';
import { SetupModal } from './ui/setup';
import { parseNote } from './content/article';
import { loadImage } from './assets';
import { connectBrowser, normalizeToken } from './browser/runtime';
import { probeTabs } from './browser/article-tabs';
import type { RuntimePaths } from './browser/discovery';
import { saveDraft } from './browser/x-draft';
import type { DraftSaveSession } from './browser/x-draft';
import { DiagnosticLog } from './diagnostics';
import { DiagnosticModal } from './ui/diagnostic-modal';
import { X_PUBLISHER_ICON, X_PUBLISHER_ICON_SVG } from './ui/icons';
import type { BrowserBridge, ConnectionSettings, DraftResult, MediaAsset, ParsedNote, Progress } from './model';

type ConnectionTestState = 'testing' | 'passed' | 'failed';

export default class MarkdownXPublisher extends Plugin {
  settings: PublisherSettings = { ...DEFAULT_SETTINGS };
  busy = false;
  private bridge: BrowserBridge | null = null;
  private bridgeSettings: ConnectionSettings | null = null;
  private unloaded = false;
  private diagnosticLog: DiagnosticLog | undefined;
  private connectionTest: { settings: ConnectionSettings; result: ConnectionTestState } | null = null;

  get diagnostics(): DiagnosticLog {
    return this.diagnosticLog ??= new DiagnosticLog(this.app, this.manifest?.dir ?? `${this.app.vault.configDir ?? '.obsidian'}/plugins/markdown-x-publisher`, this.manifest?.version);
  }

  async onload(): Promise<void> {
    await this.diagnostics.init();
    if (this.unloaded) return;
    const saved = await this.loadData() as Partial<PublisherSettings> | null;
    if (this.unloaded) return;
    this.settings = {
      nodePath: typeof saved?.nodePath === 'string' ? saved.nodePath : '',
      mcpPath: typeof saved?.mcpPath === 'string' ? saved.mcpPath : '',
      secretName: typeof saved?.secretName === 'string' ? saved.secretName : DEFAULT_SETTINGS.secretName,
      autoPreview: typeof saved?.autoPreview === 'boolean' ? saved.autoPreview : true
    };
    addIcon(X_PUBLISHER_ICON, X_PUBLISHER_ICON_SVG);
    this.addSettingTab(new PublisherSettingTab(this.app, this));
    this.registerView(PREVIEW_TYPE, leaf => new ArticlePreview(leaf, this));
    this.addRibbonIcon(X_PUBLISHER_ICON, '预览 X 文章', () => { void openPreview(this); });
    this.addCommand({ id: 'open-preview', name: '预览 X 文章', callback: () => openPreview(this) });
    this.addCommand({ id: 'save-draft', name: '保存到 X 草稿', checkCallback: checking => {
      const file = this.app.workspace.getActiveFile();
      if (file?.extension !== 'md') return false;
      if (!checking) void this.openDraft(file);
      return true;
    } });
    this.addCommand({ id: 'connection-guide', name: '浏览器连接说明', callback: () => this.showSetup() });
    this.addCommand({ id: 'diagnostics', name: '查看问题日志', callback: () => this.showDiagnostics() });
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (file instanceof TFile && file.extension === 'md') {
        menu.addItem(item => item.setTitle('保存到 X 草稿').setIcon(X_PUBLISHER_ICON).onClick(() => { void this.openDraft(file); }));
      }
    }));
  }

  connectionSettings(): ConnectionSettings {
    return { nodePath: this.settings.nodePath, mcpPath: this.settings.mcpPath,
      token: this.settings.secretName ? this.app.secretStorage.getSecret(this.settings.secretName) ?? '' : '' };
  }
  connectionTestResult(): ConnectionTestState | null {
    if (this.unloaded || !this.connectionTest) return null;
    if (this.sameConnection(this.connectionTest.settings, this.connectionSettings())) return this.connectionTest.result;
    // A credential write is provisional until saveData succeeds. Keep the old
    // result available if that write fails and SecretStorage is rolled back.
    if (!this.busy) this.connectionTest = null;
    return null;
  }
  async saveSettings(): Promise<void> {
    if (this.bridgeSettings && !this.sameConnection(this.bridgeSettings, this.connectionSettings())) await this.releaseBridge();
    await this.saveData(this.settings);
    this.invalidateChangedConnectionTest();
  }
  async saveAutoPreview(value: boolean): Promise<void> {
    if (this.unloaded || this.busy) throw new Error('当前操作尚未完成，请稍后再修改。');
    this.busy = true;
    try {
      const next = { ...this.settings, autoPreview: value };
      await this.saveData(next);
      this.settings = next;
    } finally { this.busy = false; }
  }
  async saveRuntimePaths(paths: RuntimePaths): Promise<void> {
    if (this.unloaded) throw new Error('插件已停用，请重新打开设置。');
    if (this.busy) throw new Error('正在连接浏览器或保存草稿，请完成后再保存配置。');
    this.busy = true;
    try {
      const next = { ...this.settings, nodePath: paths.nodePath, mcpPath: paths.mcpPath };
      // Keep the active pair and connection intact until both paths are persisted.
      await this.saveData(next);
      this.settings = next;
      this.invalidateChangedConnectionTest();
      if (this.bridgeSettings && !this.sameConnection(this.bridgeSettings, this.connectionSettings())) await this.releaseBridge();
    } finally { this.busy = false; }
  }

  async saveConnectionToken(value: string): Promise<void> {
    if (this.unloaded) throw new Error('插件已停用，请重新打开设置。');
    if (this.busy) throw new Error('正在连接浏览器或保存草稿，请完成后再保存密钥。');
    const token = normalizeToken(value);
    if (!token) throw new Error('请先粘贴从 Playwright 扩展复制的密钥。');
    const name = DEFAULT_SETTINGS.secretName;
    const previous = this.app.secretStorage.getSecret(name) ?? '';
    this.busy = true;
    try {
      // Existing custom associations remain readable; edits use the plugin's own key.
      this.app.secretStorage.setSecret(name, token);
      const next = { ...this.settings, secretName: name };
      try { await this.saveData(next); }
      catch (error) { this.app.secretStorage.setSecret(name, previous); throw error; }
      this.settings = next;
      this.invalidateChangedConnectionTest();
      if (this.bridgeSettings && !this.sameConnection(this.bridgeSettings, this.connectionSettings())) await this.releaseBridge();
    } catch {
      // SecretStorage and persistence errors must never echo the secret value.
      throw new Error('密钥未能保存，请重试；仍然失败时重新打开设置检查。');
    } finally { this.busy = false; }
  }
  showSetup(): void { new SetupModal(this.app).open(); }
  showDiagnostics(): void { new DiagnosticModal(this.app, this.diagnostics).open(); }

  private sameConnection(left: ConnectionSettings, right: ConnectionSettings): boolean {
    return left.nodePath === right.nodePath && left.mcpPath === right.mcpPath && left.token === right.token;
  }

  private invalidateChangedConnectionTest(): void {
    if (this.connectionTest && !this.sameConnection(this.connectionTest.settings, this.connectionSettings())) this.connectionTest = null;
  }

  private assertConnectionCurrent(settings: ConnectionSettings): void {
    if (this.unloaded) throw new Error('插件已停用，连接或保存已取消。');
    if (!this.sameConnection(settings, this.connectionSettings())) throw new Error('浏览器连接设置已更改，请重新操作。');
  }

  private async releaseBridge(): Promise<void> {
    const bridge = this.bridge;
    this.bridge = null;
    this.bridgeSettings = null;
    // Closing only releases MCP. A cleanup error must not replace a saved draft or the original failure.
    try { await bridge?.close(); } catch { /* Best-effort cleanup. */ }
  }

  private async getBridge(settings: ConnectionSettings): Promise<BrowserBridge> {
    this.assertConnectionCurrent(settings);
    if (!settings.token) throw new Error('请先在插件设置中配置浏览器连接凭据，并测试连接。');
    if (this.bridgeSettings && !this.sameConnection(this.bridgeSettings, settings)) await this.releaseBridge();
    this.assertConnectionCurrent(settings);
    if (this.bridge) {
      const bridge = this.bridge;
      try {
        await probeTabs(bridge);
        this.assertConnectionCurrent(settings);
        if (this.bridge === bridge) return bridge;
      } catch {
        // Only reconnect before an operation starts; never replay an article upload.
        await this.releaseBridge();
        this.assertConnectionCurrent(settings);
      }
    }
    const connectingAt = Date.now();
    const bridge = await connectBrowser(settings, (event, details) => this.diagnostics.record(event, details));
    let adopted = false;
    try {
      this.assertConnectionCurrent(settings);
      this.bridge = bridge;
      this.bridgeSettings = { ...settings };
      adopted = true;
      // This also establishes the real extension connection for the connection-test button.
      await probeTabs(bridge, connectingAt);
      this.assertConnectionCurrent(settings);
      if (this.bridge !== bridge) throw new Error('浏览器连接已释放，请重新操作。');
      return bridge;
    } catch (error) {
      if (this.bridge === bridge) await this.releaseBridge();
      else if (!adopted) { try { await bridge.close(); } catch { /* Preserve the original failure. */ } }
      throw error;
    }
  }

  async testConnection(): Promise<string> {
    if (this.unloaded) throw new Error('插件已停用，连接已取消。');
    if (this.busy) throw new Error('正在连接浏览器或保存草稿，请稍候。');
    const attempt = { settings: this.connectionSettings(), result: 'testing' as ConnectionTestState };
    this.connectionTest = attempt;
    this.busy = true;
    this.diagnostics.start('connection');
    const started = Date.now();
    try {
      await this.getBridge(attempt.settings);
      if (this.connectionTest === attempt) attempt.result = 'passed';
      this.diagnostics.record('operation.completed', { operation: 'connection', elapsedMs: Date.now() - started });
      return '已连接到 Chrome';
    } catch (error) {
      if (this.connectionTest === attempt) {
        if (!this.unloaded && this.sameConnection(attempt.settings, this.connectionSettings())) attempt.result = 'failed';
        else this.connectionTest = null;
      }
      this.diagnostics.fail('connection', error); await this.releaseBridge(); throw error;
    }
    finally { this.busy = false; await this.diagnostics.flush(); }
  }

  async openDraft(file: TFile, sourceView?: MarkdownView): Promise<void> {
    if (this.busy) { new Notice('正在保存草稿，请稍候。'); return; }
    try {
      const views = this.app.workspace.getLeavesOfType('markdown').map(leaf => leaf.view)
        .filter((view): view is MarkdownView => view instanceof MarkdownView && view.file?.path === file.path);
      const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
      const view = sourceView && views.includes(sourceView) ? sourceView
        : activeView && views.includes(activeView) ? activeView : views[0];
      const markdown = view ? view.editor.getValue() : await this.app.vault.cachedRead(file);
      new DraftModal(this, file, parseNote(markdown, file.basename)).open();
    } catch (error) { new Notice(`无法读取文章：${error instanceof Error ? error.message : String(error)}`, 6000); }
  }

  async saveDraft(file: TFile, note: ParsedNote, progress: Progress, coverAsset?: MediaAsset, session: DraftSaveSession = {}): Promise<DraftResult> {
    if (this.unloaded) throw new Error('插件已停用，保存已取消。');
    if (this.busy) throw new Error('已有文章正在保存。');
    this.busy = true;
    this.diagnostics.start('save', session);
    const started = Date.now();
    let stage = 'prepare';
    const diagnostic = (event: string, details?: Record<string, string | number | boolean | null>): void => {
      if (details?.stage && typeof details.stage === 'string') stage = details.stage;
      this.diagnostics.record(event, details);
    };
    try {
      const connection = this.connectionSettings();
      if (!connection.token) throw new Error('请先在插件设置中配置浏览器连接凭据，并测试连接。');
      const reuse = Boolean(session.pendingVerification || (session.resumable && session.layout && session.mediaUpload?.result));
      if (!reuse) progress('正在准备正文图片…');
      const sources = reuse ? [] : [...new Set(note.blocks.filter(block => block.type === 'image').map(block => block.source))];
      const assets = [];
      for (const [index, source] of sources.entries()) {
        const imageStarted = Date.now();
        const asset = await loadImage(this.app, source, file.path);
        assets.push(asset);
        diagnostic('image.prepared', { index: index + 1, total: sources.length, mime: asset.mime, bytes: Math.floor(asset.base64.length * 3 / 4), durationMs: Date.now() - imageStarted });
      }
      progress('正在连接日常 Chrome…');
      stage = 'connection';
      const bridge = await this.getBridge(connection);
      stage = 'draft';
      const request = reuse ? undefined : { title: note.title, blocks: note.blocks, images: assets, cover: coverAsset };
      const result = await saveDraft(bridge, request, progress, diagnostic, session);
      diagnostic('operation.completed', { operation: 'save', elapsedMs: Date.now() - started });
      return result;
    } catch (error) {
      this.diagnostics.fail(stage, error);
      if (!session.resumable) await this.releaseBridge();
      throw error;
    } finally {
      this.busy = false;
      await this.diagnostics.flush();
    }
  }

  onunload(): void { this.unloaded = true; this.connectionTest = null; void this.releaseBridge(); void this.diagnosticLog?.flush(); }
}
