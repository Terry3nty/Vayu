import { Component, OnDestroy, isDevMode, signal } from '@angular/core';
import { RouterOutlet } from '@angular/router';

type SessionState = 'idle' | 'waiting' | 'connected' | 'disconnected' | 'expired' | 'error';

interface RelaySessionStatus {
  connected: boolean;
  expiresAt: number | null;
}

function isRelaySessionStatus(value: unknown): value is RelaySessionStatus {
  return (
    typeof value === 'object' &&
    value !== null &&
    'connected' in value &&
    typeof value.connected === 'boolean' &&
    'expiresAt' in value &&
    (value.expiresAt === null ||
      (typeof value.expiresAt === 'number' && Number.isFinite(value.expiresAt)))
  );
}

function createAgentCommand(port: number, sessionId: string, relayUrl: string): string {
  const releaseBaseUrl =
    'https://github.com/Terry3nty/Vayu/releases/latest/download/vayu-agent-';
  const args = `--port ${port} --session ${sessionId} --relay ${relayUrl}`;
  const userAgent = navigator.userAgent.toLowerCase();

  if (userAgent.includes('windows')) {
    const downloadUrl = `${releaseBaseUrl}windows-x86_64.exe`;
    return `$agent = Join-Path $env:TEMP 'vayu-agent.exe'; Invoke-WebRequest -UseBasicParsing -Uri '${downloadUrl}' -OutFile $agent; & $agent ${args}`;
  }

  const asset = userAgent.includes('macintosh') || userAgent.includes('mac os')
    ? 'macos-universal'
    : 'linux-x86_64';
  const downloadUrl = `${releaseBaseUrl}${asset}`;
  const agentPath = '"$HOME/.local/bin/vayu-agent"';
  return `mkdir -p "$HOME/.local/bin" && curl -fL '${downloadUrl}' -o ${agentPath} && chmod +x ${agentPath} && ${agentPath} ${args}`;
}

function createWslAgentCommand(port: number, sessionId: string, relayUrl: string): string {
  const downloadUrl =
    'https://github.com/Terry3nty/Vayu/releases/latest/download/vayu-agent-linux-x86_64';
  const args = `--port ${port} --session ${sessionId} --relay ${relayUrl}`;
  return `mkdir -p "$HOME/.local/bin" && curl -fL '${downloadUrl}' -o "$HOME/.local/bin/vayu-agent" && chmod +x "$HOME/.local/bin/vayu-agent" && "$HOME/.local/bin/vayu-agent" ${args}`;
}

@Component({
  imports: [RouterOutlet],
  selector: 'app-root',
  templateUrl: './app.html',
})
export class App implements OnDestroy {
  protected readonly currentYear = new Date().getFullYear();
  protected readonly localPort = signal<number | null>(null);
  protected readonly urlError = signal('');
  protected readonly sessionId = signal('');
  protected readonly previewUrl = signal('');
  protected readonly agentCommand = signal('');
  protected readonly wslCommand = signal('');
  protected readonly sessionState = signal<SessionState>('idle');
  protected readonly secondsRemaining = signal<number | null>(null);
  protected readonly sessionError = signal('');
  protected readonly copyMessage = signal('');

  private readonly relayBaseUrl = isDevMode()
    ? 'http://127.0.0.1:8787'
    : 'https://relay.vayu-relay.workers.dev';
  private activeSessionId: string | null = null;
  private expiresAt: number | null = null;
  private waitingSince = 0;
  private statusTimer: ReturnType<typeof setTimeout> | null = null;
  private countdownTimer: ReturnType<typeof setInterval> | null = null;

  protected get sessionStatusLabel(): string {
    switch (this.sessionState()) {
      case 'waiting':
        return 'Waiting for your local agent';
      case 'connected':
        return 'Your preview is live';
      case 'disconnected':
        return 'The local agent disconnected';
      case 'expired':
        return 'This preview has expired';
      case 'error':
        return 'Could not reach the relay';
      default:
        return '';
    }
  }

  protected get sessionInstructions(): string {
    switch (this.sessionState()) {
      case 'waiting':
        return 'Copy and run the command below in a terminal. It downloads the Vayu agent and connects your preview; Cargo is not required.';
      case 'connected':
        return 'Your local app is connected. Share the preview link while the five-minute session is active.';
      case 'disconnected':
        return 'Run the command below again to reconnect this session before it expires.';
      case 'expired':
        return 'The five-minute window has ended. Create a new preview to get another link.';
      case 'error':
        return this.sessionError();
      default:
        return '';
    }
  }

  protected get agentCommandShell(): string {
    return navigator.userAgent.toLowerCase().includes('windows')
      ? 'RUN THIS IN WINDOWS POWERSHELL (NO CARGO REQUIRED)'
      : 'RUN THIS IN YOUR TERMINAL (NO CARGO REQUIRED)';
  }

  protected get formattedCountdown(): string {
    const remaining = this.secondsRemaining();
    if (remaining === null) {
      return '';
    }

    const minutes = Math.floor(remaining / 60)
      .toString()
      .padStart(2, '0');
    const seconds = (remaining % 60).toString().padStart(2, '0');
    return `${minutes}:${seconds}`;
  }

  protected resetPreviewState(): void {
    this.localPort.set(null);
    this.urlError.set('');
  }

  protected preparePreview(event: SubmitEvent, value: string): void {
    event.preventDefault();
    this.resetPreviewState();
    this.clearSessionView();

    let url: URL;
    try {
      url = new URL(value.trim());
    } catch {
      this.urlError.set('Paste a local URL like http://localhost:4200.');
      return;
    }

    const localHosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
    if (!['http:', 'https:'].includes(url.protocol) || !localHosts.has(url.hostname)) {
      this.urlError.set('Use a localhost address, such as http://localhost:4200.');
      return;
    }

    if (url.username || url.password) {
      this.urlError.set('Local URLs with usernames or passwords are not supported.');
      return;
    }

    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      this.urlError.set('Enter a port between 1 and 65535.');
      return;
    }

    if (!globalThis.crypto?.randomUUID) {
      this.urlError.set('Secure session IDs are unavailable in this browser.');
      return;
    }

    const sessionId = globalThis.crypto.randomUUID();
    const relayUrl = new URL(this.relayBaseUrl);
    const websocketRelayUrl = new URL(this.relayBaseUrl);
    websocketRelayUrl.protocol = relayUrl.protocol === 'https:' ? 'wss:' : 'ws:';

    this.localPort.set(port);
    this.sessionId.set(sessionId);
    this.previewUrl.set(new URL(`/t/${sessionId}/`, relayUrl).toString());
    this.agentCommand.set(
      createAgentCommand(port, sessionId, websocketRelayUrl.origin)
    );
    this.wslCommand.set(
      navigator.userAgent.toLowerCase().includes('windows')
        ? createWslAgentCommand(port, sessionId, websocketRelayUrl.origin)
        : ''
    );
    this.sessionState.set('waiting');
    this.sessionError.set('');
    this.copyMessage.set('');
    this.activeSessionId = sessionId;
    this.waitingSince = Date.now();
    void this.checkSessionStatus(sessionId);
  }

  protected async copyText(kind: 'link' | 'command' | 'wsl'): Promise<void> {
    const text =
      kind === 'link'
        ? this.previewUrl()
        : kind === 'wsl'
          ? this.wslCommand()
          : this.agentCommand();
    if (!text) {
      return;
    }

    try {
      await navigator.clipboard.writeText(text);
      this.copyMessage.set(
        kind === 'link'
          ? 'Preview link copied.'
          : kind === 'wsl'
            ? 'WSL agent command copied.'
            : 'Agent command copied.'
      );
    } catch {
      this.copyMessage.set('Clipboard unavailable. Select the text and copy it manually.');
    }
  }

  protected retrySessionCheck(): void {
    if (!this.activeSessionId) {
      return;
    }

    this.waitingSince = Date.now();
    this.sessionError.set('');
    this.sessionState.set('waiting');
    void this.checkSessionStatus(this.activeSessionId);
  }

  ngOnDestroy(): void {
    this.stopTimers();
    this.activeSessionId = null;
  }

  private async checkSessionStatus(sessionId: string): Promise<void> {
    if (this.activeSessionId !== sessionId) {
      return;
    }

    const statusUrl = new URL('/status', this.relayBaseUrl);
    statusUrl.searchParams.set('session', sessionId);

    try {
      const response = await fetch(statusUrl, { cache: 'no-store' });
      if (!response.ok) {
        throw new Error(`Relay returned HTTP ${response.status}.`);
      }

      const payload: unknown = await response.json();
      if (!isRelaySessionStatus(payload)) {
        throw new Error('Relay returned an invalid session status.');
      }
      if (this.activeSessionId !== sessionId) {
        return;
      }
      if (payload.connected && payload.expiresAt === null) {
        throw new Error('Relay reported a connected session without an expiry time.');
      }

      if (payload.connected && payload.expiresAt !== null) {
        this.expiresAt = payload.expiresAt;
        this.sessionState.set('connected');
        this.sessionError.set('');
        this.updateCountdown();
        if (this.sessionState() === 'connected') {
          this.scheduleStatusCheck(sessionId, 5000);
        }
        return;
      }

      if (payload.expiresAt !== null) {
        this.expiresAt = payload.expiresAt;
      }
      if (this.expiresAt !== null && Date.now() >= this.expiresAt) {
        this.expireSession();
        return;
      }

      this.sessionState.set(this.expiresAt === null ? 'waiting' : 'disconnected');
      if (
        this.sessionState() === 'waiting' &&
        Date.now() - this.waitingSince >= 5 * 60 * 1000
      ) {
        this.sessionState.set('error');
        this.sessionError.set('The agent has not connected yet. Start it, then retry the status check.');
        return;
      }

      this.updateCountdown();
      this.scheduleStatusCheck(sessionId, this.sessionState() === 'waiting' ? 2000 : 5000);
    } catch (error) {
      if (this.activeSessionId !== sessionId) {
        return;
      }

      const reason = error instanceof Error ? error.message : 'Unknown network error.';
      this.sessionState.set('error');
      this.sessionError.set(`Could not check the relay: ${reason}`);
    }
  }

  private scheduleStatusCheck(sessionId: string, delay: number): void {
    if (this.statusTimer !== null) {
      clearTimeout(this.statusTimer);
    }
    this.statusTimer = setTimeout(() => {
      void this.checkSessionStatus(sessionId);
    }, delay);
  }

  private updateCountdown(): void {
    if (this.expiresAt === null) {
      return;
    }

    const remaining = Math.max(0, Math.ceil((this.expiresAt - Date.now()) / 1000));
    this.secondsRemaining.set(remaining);
    if (remaining === 0) {
      this.expireSession();
      return;
    }

    if (this.countdownTimer === null) {
      this.countdownTimer = setInterval(() => this.updateCountdown(), 1000);
    }
  }

  private expireSession(): void {
    this.sessionState.set('expired');
    this.secondsRemaining.set(0);
    this.stopTimers();
  }

  private clearSessionView(): void {
    this.stopTimers();
    this.activeSessionId = null;
    this.expiresAt = null;
    this.sessionId.set('');
    this.previewUrl.set('');
    this.agentCommand.set('');
    this.wslCommand.set('');
    this.sessionState.set('idle');
    this.secondsRemaining.set(null);
    this.sessionError.set('');
    this.copyMessage.set('');
  }

  private stopTimers(): void {
    if (this.statusTimer !== null) {
      clearTimeout(this.statusTimer);
      this.statusTimer = null;
    }
    if (this.countdownTimer !== null) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
  }
}
