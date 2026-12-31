import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ChildProcess, fork } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import moment from 'moment-timezone';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegPath from 'ffmpeg-static';
import { MezonClientService } from '../../mezon/services/client.service';
import type { WorkerCommand, WorkerEvent } from './sfu/ncc8-publisher.worker';

const COUNTDOWN_DURATION_SEC = 120;
const MIN_COUNTDOWN_REMAINING_SEC = 2;
const CONFLICT_RETRY_INTERVAL_MS = 4000;
const CONFLICT_RETRY_MAX_DURATION_MS = 45 * 60 * 1000;

export interface PlayNcc8Options {
  startOffsetSec?: number;
  skipIfAlreadyPlaying?: boolean;
}

export interface PlayNcc8CountdownOptions {
  alignTo1130IfBeforeWindow?: boolean;
  alignTo1130Strict?: boolean;
  targetHour?: number;
  targetMinute?: number;
}

export interface PlayNcc8Result {
  status: 'playing' | 'switched' | 'waiting_conflict';
  countdownStarted?: boolean;
  startOffsetSec?: number;
}

type DesiredSession =
  | {
      mode: 'direct';
      fileUrl: string;
      originChannelId?: string;
      startedAt?: number;
      retryDeadline: number;
    }
  | {
      mode: 'countdown';
      countdownPath: string;
      mainFileUrl: string;
      mainOriginChannelId?: string;
      target1130Ms?: number;
      retryDeadline: number;
    };

class WorkerRequestError extends Error {
  constructor(
    message: string,
    public readonly statusCode?: number,
  ) {
    super(message);
    this.name = 'WorkerRequestError';
  }
}

@Injectable()
export class NCC8Service implements OnModuleDestroy {
  private readonly logger = new Logger(NCC8Service.name);
  private worker?: ChildProcess;
  private currentCleanUrl?: string;
  private sessionHasVideo = false;
  private encoder?: { worker: ChildProcess; cleanUrl: string };
  private operation: Promise<void> = Promise.resolve();
  private desiredSession?: DesiredSession;
  private retryTimer?: NodeJS.Timeout;
  private retryGeneration = 0;
  private activeWorkerGen = 0;

  constructor(private clientService: MezonClientService) {
    ffmpeg.setFfmpegPath(ffmpegPath);
    ffmpeg.setFfprobePath(process.env.FFPROBE_PATH || '/usr/bin/ffprobe');
  }

  async onModuleDestroy(): Promise<void> {
    this.cancelRetryState();
    await this.stopEncoder();
    await this.stopCurrentPublisher();
  }

  getCountdownFilePath(): string {
    const envPath = process.env.NCC8_COUNTDOWN_URL?.trim();
    if (envPath) return envPath;

    const candidates = [
      path.join(process.cwd(), 'dist', 'public', 'ncc8-countdown-2m.mp4'),
      path.join(process.cwd(), 'src', 'public', 'ncc8-countdown-2m.mp4'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return candidates[1];
  }

  playNcc8(
    fileUrl: string,
    originChannelId?: string,
    options: PlayNcc8Options = {},
  ): Promise<PlayNcc8Result> {
    return this.enqueue(async () => {
      const cleanUrl = fileUrl.split('?')[0];
      if (
        options.skipIfAlreadyPlaying &&
        this.isWorkerAlive() &&
        this.currentCleanUrl === cleanUrl
      ) {
        this.logger.log(
          `[NCC8Service] ${cleanUrl} is already playing; skipping restart.`,
        );
        return { status: 'playing' };
      }

      const gen = this.resetRetryState({
        mode: 'direct',
        fileUrl,
        originChannelId,
        retryDeadline: Date.now() + CONFLICT_RETRY_MAX_DURATION_MS,
      });

      return this.publishOrSwitchInternal({
        fileUrl,
        originChannelId,
        startOffsetSec: options.startOffsetSec ?? 0,
        retryGen: gen,
        onLive: () => {
          if (this.desiredSession?.mode === 'direct') {
            this.desiredSession.startedAt = Date.now();
          }
        },
      });
    });
  }

  playNcc8WithCountdown(
    mainFileUrl: string,
    mainOriginChannelId?: string,
    options: PlayNcc8CountdownOptions = {},
  ): Promise<PlayNcc8Result> {
    return this.enqueue(async () => {
      const countdownPath = this.getCountdownFilePath();
      const target1130Ms = this.resolveTarget1130Ms(options);
      const startOffsetSec = this.computeCountdownOffset(target1130Ms);

      // If aligned to 11:30 and less than 2s remain (or already past 11:30), play main directly
      if (startOffsetSec === null) {
        this.logger.log(
          '[NCC8Service] Countdown window to 11:30 has elapsed; playing main NCC8 directly.',
        );
        const gen = this.resetRetryState({
          mode: 'direct',
          fileUrl: mainFileUrl,
          originChannelId: mainOriginChannelId,
          retryDeadline: Date.now() + CONFLICT_RETRY_MAX_DURATION_MS,
        });
        return this.publishOrSwitchInternal({
          fileUrl: mainFileUrl,
          originChannelId: mainOriginChannelId,
          startOffsetSec: 0,
          retryGen: gen,
          onLive: () => {
            if (this.desiredSession?.mode === 'direct') {
              this.desiredSession.startedAt = Date.now();
            }
          },
        });
      }

      // Pre-encode main episode in the background while countdown plays (when enough time remains)
      const mainCleanUrl = mainFileUrl.split('?')[0];
      if (COUNTDOWN_DURATION_SEC - startOffsetSec >= 30) {
        const mainPlayUrl = await this.signPlayUrl(
          mainFileUrl,
          mainOriginChannelId,
        );
        await this.startBackgroundEncode(mainPlayUrl, mainCleanUrl);
      }

      const gen = this.resetRetryState({
        mode: 'countdown',
        countdownPath,
        mainFileUrl,
        mainOriginChannelId,
        target1130Ms,
        retryDeadline: Date.now() + CONFLICT_RETRY_MAX_DURATION_MS,
      });

      const result = await this.publishOrSwitchInternal({
        fileUrl: countdownPath,
        startOffsetSec,
        hasQueuedNext: true,
        retryGen: gen,
      });

      return {
        ...result,
        countdownStarted: result.status !== 'waiting_conflict',
        startOffsetSec,
      };
    });
  }

  encodeAhead(fileUrl: string, originChannelId?: string): Promise<void> {
    return this.enqueue(async () => {
      const cleanUrl = fileUrl.split('?')[0];
      const playUrl = await this.signPlayUrl(fileUrl, originChannelId);
      await this.startBackgroundEncode(playUrl, cleanUrl);
    });
  }

  encodeAndWait(fileUrl: string, originChannelId?: string): Promise<void> {
    return this.enqueue(async () => {
      const cleanUrl = fileUrl.split('?')[0];
      if (this.currentCleanUrl === cleanUrl) {
        return;
      }
      await this.stopEncoder();
      const playUrl = await this.signPlayUrl(fileUrl, originChannelId);
      const worker = this.spawnWorker();
      this.encoder = { worker, cleanUrl };

      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        worker.once('exit', (code) => {
          if (this.encoder?.worker === worker) {
            this.encoder = undefined;
          }
          this.logger.log(
            `[NCC8Service] Encoding of ${cleanUrl} ended with code ${code}.`,
          );
          done();
        });
        worker.once('error', (err) => {
          if (this.encoder?.worker === worker) {
            this.encoder = undefined;
          }
          this.logger.error(
            `[NCC8Service] Encoder worker error for ${cleanUrl}:`,
            err,
          );
          done();
        });
        worker.send({ type: 'encode', playUrl } satisfies WorkerCommand);
      });
    });
  }

  stopNcc8(): Promise<void> {
    return this.enqueue(async () => {
      this.cancelRetryState();
      await this.stopCurrentPublisher();
    });
  }

  private resolveTarget1130Ms(
    options: PlayNcc8CountdownOptions,
  ): number | undefined {
    if (!options.alignTo1130IfBeforeWindow && !options.alignTo1130Strict) {
      return undefined;
    }

    const nowMs = Date.now();
    const targetHour = options.targetHour ?? 11;
    const targetMinute = options.targetMinute ?? 30;
    const target1130Ms = moment
      .tz(nowMs, 'Asia/Ho_Chi_Minh')
      .hour(targetHour)
      .minute(targetMinute)
      .second(0)
      .millisecond(0)
      .valueOf();

    if (options.alignTo1130Strict) {
      return target1130Ms;
    }

    const remainingSec = (target1130Ms - nowMs) / 1000;
    if (remainingSec > 0 && remainingSec <= COUNTDOWN_DURATION_SEC) {
      return target1130Ms;
    }

    return undefined;
  }

  /**
   * Returns offset in seconds into the 2-minute countdown video,
   * or `null` if aligned to 11:30 and less than MIN_COUNTDOWN_REMAINING_SEC remain.
   */
  private computeCountdownOffset(target1130Ms?: number): number | null {
    if (target1130Ms === undefined) {
      return 0;
    }
    const remainingSec = (target1130Ms - Date.now()) / 1000;
    if (remainingSec < MIN_COUNTDOWN_REMAINING_SEC) {
      return null;
    }
    return Math.max(0, COUNTDOWN_DURATION_SEC - remainingSec);
  }

  private isWorkerAlive(): boolean {
    return (
      !!this.worker &&
      this.worker.exitCode === null &&
      this.worker.signalCode === null &&
      this.worker.connected
    );
  }

  private resetRetryState(session: DesiredSession): number {
    this.retryGeneration += 1;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.desiredSession = session;
    return this.retryGeneration;
  }

  private cancelRetryState(): void {
    this.retryGeneration += 1;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.desiredSession = undefined;
  }

  private scheduleRetry(gen: number, reason: string): void {
    if (gen !== this.retryGeneration || !this.desiredSession) {
      return;
    }
    if (Date.now() >= this.desiredSession.retryDeadline) {
      this.logger.warn(
        `[NCC8Service] Retry deadline reached (${reason}). Giving up auto-rejoin.`,
      );
      this.desiredSession = undefined;
      return;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
    }

    this.logger.warn(
      `[NCC8Service] ${reason}. Scheduling auto-rejoin in ${CONFLICT_RETRY_INTERVAL_MS / 1000}s...`,
    );

    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.enqueue(async () => {
        if (gen !== this.retryGeneration || !this.desiredSession) {
          return;
        }
        const session = this.desiredSession;

        try {
          if (session.mode === 'countdown') {
            const offset = this.computeCountdownOffset(session.target1130Ms);
            if (offset === null) {
              // Past 11:30 while waiting — promote directly to main NCC8 episode
              this.logger.log(
                '[NCC8Service] Reached 11:30 during retry; promoting directly to main NCC8.',
              );
              this.desiredSession = {
                mode: 'direct',
                fileUrl: session.mainFileUrl,
                originChannelId: session.mainOriginChannelId,
                retryDeadline: session.retryDeadline,
              };
              await this.publishOrSwitchInternal({
                fileUrl: session.mainFileUrl,
                originChannelId: session.mainOriginChannelId,
                startOffsetSec: 0,
                retryGen: gen,
                onLive: () => {
                  if (this.desiredSession?.mode === 'direct') {
                    this.desiredSession.startedAt = Date.now();
                  }
                },
              });
              return;
            }

            await this.publishOrSwitchInternal({
              fileUrl: session.countdownPath,
              startOffsetSec: offset,
              hasQueuedNext: true,
              retryGen: gen,
            });
            return;
          }

          const resumeOffsetSec = session.startedAt
            ? Math.max(0, (Date.now() - session.startedAt) / 1000)
            : 0;
          await this.publishOrSwitchInternal({
            fileUrl: session.fileUrl,
            originChannelId: session.originChannelId,
            startOffsetSec: resumeOffsetSec,
            retryGen: gen,
            onLive: () => {
              if (
                this.desiredSession?.mode === 'direct' &&
                !this.desiredSession.startedAt
              ) {
                this.desiredSession.startedAt = Date.now();
              }
            },
          });
        } catch (err) {
          this.logger.error(
            `[NCC8Service] Auto-rejoin attempt failed: ${(err as any)?.message || err}`,
          );
          this.scheduleRetry(gen, 'Auto-rejoin attempt failed');
        }
      });
    }, CONFLICT_RETRY_INTERVAL_MS);
  }

  private async publishOrSwitchInternal(params: {
    fileUrl: string;
    originChannelId?: string;
    startOffsetSec: number;
    hasQueuedNext?: boolean;
    retryGen: number;
    onLive?: () => void;
  }): Promise<PlayNcc8Result> {
    const {
      fileUrl,
      originChannelId,
      startOffsetSec,
      hasQueuedNext,
      retryGen,
      onLive,
    } = params;
    const cleanUrl = fileUrl.split('?')[0];
    this.logger.log(
      `[NCC8Service] Starting playback for ${cleanUrl} (offset=${startOffsetSec.toFixed(1)}s, originChannelId=${originChannelId})...`,
    );

    const channelId = process.env.MEZON_NCC8_CHANNEL_ID;
    this.logger.log(`[NCC8Service] MEZON_NCC8_CHANNEL_ID: ${channelId}`);
    if (!channelId) {
      throw new Error('MEZON_NCC8_CHANNEL_ID is not configured.');
    }

    if (this.encoder?.cleanUrl === cleanUrl) {
      await this.stopEncoder();
    }

    const playUrl = await this.signPlayUrl(fileUrl, originChannelId);

    // Hot-swap on the active WHIP session if possible (keeps users connected!)
    if (
      this.isWorkerAlive() &&
      this.sessionHasVideo &&
      this.currentCleanUrl !== cleanUrl
    ) {
      try {
        this.logger.log(
          `[NCC8Service] Hot-swapping active WHIP stream to ${cleanUrl} (no disconnect)...`,
        );
        const switched = await this.requestWorker(
          this.worker!,
          {
            type: 'switch',
            playUrl,
            startOffsetSec,
            hasQueuedNext,
          },
          'switched',
          'switch',
        );
        this.currentCleanUrl = switched.playUrl.split('?')[0];
        this.activeWorkerGen = retryGen;
        onLive?.();
        this.logger.log(
          `[NCC8Service] Hot-swap completed seamlessly (video=${switched.hasVideo}).`,
        );
        return { status: 'switched' };
      } catch (switchErr) {
        this.logger.warn(
          `[NCC8Service] Hot-swap failed, falling back to fresh WHIP session: ${(switchErr as any)?.message || switchErr}`,
        );
      }
    }

    // If replaying the exact same source URL, stop first so cache/.part files don't collide
    if (this.currentCleanUrl === cleanUrl) {
      await this.stopCurrentPublisher();
    }

    // Prepare new FFmpeg/stream pipeline in an isolated worker process while old track keeps playing
    this.logger.log(
      `[NCC8Service] Opening real-time stream in worker from URL ${cleanUrl}...`,
    );
    const nextWorker = this.spawnWorker();
    let hasVideo = false;
    try {
      const prepared = await this.requestWorker(
        nextWorker,
        { type: 'prepare', playUrl, startOffsetSec, hasQueuedNext },
        'prepared',
        'prepare',
      );
      hasVideo = prepared.hasVideo;
    } catch (prepErr) {
      await this.terminateWorker(nextWorker);
      throw prepErr;
    }

    // If existing worker was audio-only and new source is also audio-only, try hot-swap too
    if (
      this.isWorkerAlive() &&
      !hasVideo &&
      this.currentCleanUrl !== cleanUrl
    ) {
      try {
        await this.terminateWorker(nextWorker);
        const switched = await this.requestWorker(
          this.worker!,
          { type: 'switch', playUrl, startOffsetSec, hasQueuedNext },
          'switched',
          'switch',
        );
        this.currentCleanUrl = switched.playUrl.split('?')[0];
        this.activeWorkerGen = retryGen;
        onLive?.();
        this.logger.log('[NCC8Service] Audio-only hot-swap completed seamlessly.');
        return { status: 'switched' };
      } catch (switchErr) {
        this.logger.warn(
          `[NCC8Service] Audio-only hot-swap failed: ${(switchErr as any)?.message || switchErr}`,
        );
        // Re-prepare a fresh worker below
        return this.publishFreshWorker({
          playUrl,
          cleanUrl,
          channelId,
          startOffsetSec,
          hasQueuedNext,
          retryGen,
          onLive,
        });
      }
    }

    try {
      await this.stopCurrentPublisher();
    } catch (stopErr) {
      await this.terminateWorker(nextWorker);
      throw stopErr;
    }

    return this.publishPreparedWorker({
      nextWorker,
      cleanUrl,
      hasVideo,
      channelId,
      retryGen,
      onLive,
    });
  }

  private async publishFreshWorker(params: {
    playUrl: string;
    cleanUrl: string;
    channelId: string;
    startOffsetSec: number;
    hasQueuedNext?: boolean;
    retryGen: number;
    onLive?: () => void;
  }): Promise<PlayNcc8Result> {
    await this.stopCurrentPublisher();
    const nextWorker = this.spawnWorker();
    let hasVideo = false;
    try {
      const prepared = await this.requestWorker(
        nextWorker,
        {
          type: 'prepare',
          playUrl: params.playUrl,
          startOffsetSec: params.startOffsetSec,
          hasQueuedNext: params.hasQueuedNext,
        },
        'prepared',
        'prepare',
      );
      hasVideo = prepared.hasVideo;
    } catch (prepErr) {
      await this.terminateWorker(nextWorker);
      throw prepErr;
    }

    return this.publishPreparedWorker({
      nextWorker,
      cleanUrl: params.cleanUrl,
      hasVideo,
      channelId: params.channelId,
      retryGen: params.retryGen,
      onLive: params.onLive,
    });
  }

  private async publishPreparedWorker(params: {
    nextWorker: ChildProcess;
    cleanUrl: string;
    hasVideo: boolean;
    channelId: string;
    retryGen: number;
    onLive?: () => void;
  }): Promise<PlayNcc8Result> {
    const { nextWorker, cleanUrl, hasVideo, channelId, retryGen, onLive } =
      params;

    this.logger.log(
      `[NCC8Service] Pipeline ready (hasVideo=${hasVideo}). Requesting WHIP grant for channel ${channelId}...`,
    );

    let response: any;
    try {
      response = await this.clientService.getClient().getStreamPlayback({
        channel_id: channelId,
        publish: true,
      });
    } catch (clientErr) {
      await this.terminateWorker(nextWorker);
      if (this.isConflictError(clientErr)) {
        this.scheduleRetry(
          retryGen,
          'getStreamPlayback returned 409 Conflict (another publisher is active)',
        );
        return { status: 'waiting_conflict' };
      }
      this.logger.error(
        '[NCC8Service] client.getStreamPlayback failed:',
        clientErr,
      );
      throw clientErr;
    }

    this.logger.log(
      '[NCC8Service] getStreamPlayback response: ' + JSON.stringify(response),
    );

    if (!response?.token || !response?.whip_url) {
      await this.terminateWorker(nextWorker);
      throw new Error(
        `Mezon did not return a valid WHIP endpoint or token. Response: ${JSON.stringify(response)}`,
      );
    }

    this.worker = nextWorker;
    this.currentCleanUrl = cleanUrl;
    this.sessionHasVideo = hasVideo;
    this.activeWorkerGen = retryGen;
    let publishStarted = false;

    nextWorker.on('message', (event: WorkerEvent) => {
      if (!event || typeof event !== 'object') return;
      if (event.type === 'source_ended') {
        if (this.worker === nextWorker) {
          void this.handleWorkerSourceEnded(nextWorker, this.activeWorkerGen);
        }
        return;
      }

      if (event.type === 'switched') {
        if (this.worker === nextWorker) {
          const switchedClean = event.playUrl.split('?')[0];
          this.currentCleanUrl = switchedClean;
          this.logger.log(
            `[NCC8Service] Active stream transitioned to ${switchedClean} (video=${event.hasVideo}).`,
          );
        }
        return;
      }

      if (event.type === 'ended') {
        const wasCurrent = this.worker === nextWorker;
        const workerGen = this.activeWorkerGen;
        if (wasCurrent) {
          this.worker = undefined;
          this.currentCleanUrl = undefined;
          this.sessionHasVideo = false;
        }
        if (event.error) {
          this.logger.error(
            `[NCC8Service] NCC8 WHIP publisher stopped unexpectedly: ${event.error}`,
          );
          if (wasCurrent) {
            this.scheduleRetry(
              workerGen,
              `WHIP stream disconnected (${event.error})`,
            );
          }
        } else {
          this.logger.log('[NCC8Service] NCC8 WHIP stream finished.');
          if (wasCurrent && workerGen === this.retryGeneration) {
            this.desiredSession = undefined;
          }
        }
      }
    });

    nextWorker.once('exit', (code, signal) => {
      const wasCurrent = this.worker === nextWorker;
      const workerGen = this.activeWorkerGen;
      if (wasCurrent) {
        this.worker = undefined;
        this.currentCleanUrl = undefined;
        this.sessionHasVideo = false;
      }
      if (wasCurrent && publishStarted && (code !== 0 || signal !== null)) {
        this.scheduleRetry(
          workerGen,
          `NCC8 worker crashed unexpectedly (code=${code}, signal=${signal})`,
        );
      }
    });

    try {
      await this.requestWorker(
        nextWorker,
        { type: 'publish', whipUrl: response.whip_url, token: response.token },
        'started',
        'publish',
      );
      publishStarted = true;
      onLive?.();
      this.logger.log(
        `[NCC8Service] NCC8 is publishing live through Mezon WHIP (video=${hasVideo}).`,
      );
      return { status: 'playing' };
    } catch (error) {
      if (this.worker === nextWorker) {
        this.worker = undefined;
        this.currentCleanUrl = undefined;
        this.sessionHasVideo = false;
      }
      await this.terminateWorker(nextWorker);

      if (this.isConflictError(error)) {
        this.scheduleRetry(
          retryGen,
          'WHIP publish returned 409 Conflict (another publisher is active)',
        );
        return { status: 'waiting_conflict' };
      }

      this.logger.error('[NCC8Service] worker publish failed:', error);
      throw error;
    }
  }

  private handleWorkerSourceEnded(
    sourceWorker: ChildProcess,
    expectedGen: number,
  ): Promise<void> {
    return this.enqueue(async () => {
      if (
        this.worker !== sourceWorker ||
        expectedGen !== this.retryGeneration ||
        this.desiredSession?.mode !== 'countdown'
      ) {
        if (sourceWorker.connected) {
          try {
            sourceWorker.send({ type: 'finish_eof' } satisfies WorkerCommand);
          } catch {}
        }
        return;
      }

      const session = this.desiredSession;
      this.logger.log(
        `[NCC8Service] Countdown finished; transitioning seamlessly to ${session.mainFileUrl.split('?')[0]}...`,
      );

      this.desiredSession = {
        mode: 'direct',
        fileUrl: session.mainFileUrl,
        originChannelId: session.mainOriginChannelId,
        retryDeadline: session.retryDeadline,
      };

      try {
        await this.publishOrSwitchInternal({
          fileUrl: session.mainFileUrl,
          originChannelId: session.mainOriginChannelId,
          startOffsetSec: 0,
          retryGen: expectedGen,
          onLive: () => {
            if (this.desiredSession?.mode === 'direct') {
              this.desiredSession.startedAt = Date.now();
            }
          },
        });
      } catch (err) {
        this.logger.error(
          `[NCC8Service] Failed to transition from countdown to main NCC8: ${(err as any)?.message || err}`,
        );
        if (sourceWorker.connected) {
          try {
            sourceWorker.send({ type: 'finish_eof' } satisfies WorkerCommand);
          } catch {}
        }
        this.scheduleRetry(
          expectedGen,
          'Transition from countdown to main NCC8 failed',
        );
      }
    });
  }

  private isConflictError(error: unknown): boolean {
    if (error instanceof WorkerRequestError && error.statusCode === 409) {
      return true;
    }
    const anyErr = error as any;
    const status =
      anyErr?.response?.status ?? anyErr?.statusCode ?? anyErr?.status;
    if (status === 409) {
      return true;
    }
    const msg = error instanceof Error ? error.message : String(error ?? '');
    return /\b409\b|conflict/i.test(msg);
  }

  private async startBackgroundEncode(
    playUrl: string,
    cleanUrl: string,
  ): Promise<void> {
    if (
      this.currentCleanUrl === cleanUrl ||
      this.encoder?.cleanUrl === cleanUrl
    ) {
      return;
    }
    await this.stopEncoder();
    const worker = this.spawnWorker();
    this.encoder = { worker, cleanUrl };
    worker.once('exit', (code) => {
      if (this.encoder?.worker === worker) {
        this.encoder = undefined;
      }
      this.logger.log(
        `[NCC8Service] Encoding ahead of ${cleanUrl} ended with code ${code}.`,
      );
    });
    worker.send({ type: 'encode', playUrl } satisfies WorkerCommand);
  }

  private async stopEncoder(): Promise<void> {
    const encoder = this.encoder;
    this.encoder = undefined;
    if (encoder) {
      await this.terminateWorker(encoder.worker);
    }
  }

  private async signPlayUrl(
    fileUrl: string,
    originChannelId?: string,
  ): Promise<string> {
    const cleanUrl = fileUrl.split('?')[0];
    let playUrl = fileUrl;
    if (cleanUrl.includes('cdn.mezon.')) {
      let fileChannelId = originChannelId;
      if (!fileChannelId) {
        try {
          const parts = new URL(cleanUrl).pathname.split('/').filter(Boolean);
          if (parts.length >= 2 && /^\d+$/.test(parts[1])) {
            fileChannelId = parts[1];
          }
        } catch {}
      }
      if (!fileChannelId) {
        fileChannelId = process.env.MEZON_NCC8_CHANNEL_ID;
      }

      try {
        const cdnSig = await this.clientService
          .getClient()
          .generateCDNSignature({
            channel_id: fileChannelId,
          });
        if (cdnSig?.signature) {
          const sig = cdnSig.signature.startsWith('?')
            ? cdnSig.signature.slice(1)
            : cdnSig.signature;
          playUrl = `${cleanUrl}?${sig}`;
          this.logger.log(
            `[NCC8Service] Generated fresh CDN signature for fileChannelId ${fileChannelId}`,
          );
        }
      } catch (sigErr) {
        this.logger.error(
          '[NCC8Service] Failed to generate CDN signature for NCC8 playback:',
          sigErr,
        );
      }
    }
    return playUrl;
  }

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const next = this.operation.then(action, action);
    this.operation = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async stopCurrentPublisher(): Promise<void> {
    const activeWorker = this.worker;
    this.worker = undefined;
    this.currentCleanUrl = undefined;
    this.sessionHasVideo = false;
    if (!activeWorker) return;

    await this.terminateWorker(activeWorker);
    // Brief pause after awaited WHIP DELETE while getStreamPlayback + ICE/SDP finishes setup
    await new Promise((r) => setTimeout(r, 200));
    this.logger.log('NCC8 WHIP publisher stopped.');
  }

  private spawnWorker(): ChildProcess {
    const isTs = __filename.endsWith('.ts');
    const workerPath = path.join(
      __dirname,
      'sfu',
      isTs ? 'ncc8-publisher.worker.ts' : 'ncc8-publisher.worker.js',
    );
    return fork(workerPath, [], {
      execArgv: isTs ? ['-r', 'ts-node/register'] : [],
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
  }

  private requestWorker<K extends 'prepared' | 'started' | 'switched'>(
    child: ChildProcess,
    command: WorkerCommand,
    expectedType: K,
    actionName: 'prepare' | 'publish' | 'switch',
  ): Promise<Extract<WorkerEvent, { type: K }>> {
    return new Promise((resolve, reject) => {
      if (
        child.exitCode !== null ||
        child.signalCode !== null ||
        !child.connected
      ) {
        reject(new Error(`NCC8 worker is not running before ${actionName}`));
        return;
      }

      const cleanup = () => {
        child.off('message', onMessage);
        child.off('exit', onExit);
        child.off('error', onError);
      };

      const onMessage = (event: WorkerEvent) => {
        if (!event || typeof event !== 'object') return;
        if (event.type === expectedType) {
          cleanup();
          resolve(event as Extract<WorkerEvent, { type: K }>);
        } else if (event.type === 'error' && event.action === actionName) {
          cleanup();
          reject(new WorkerRequestError(event.message, event.statusCode));
        }
      };

      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        cleanup();
        reject(
          new Error(
            `NCC8 worker exited during ${actionName} (code=${code}, signal=${signal})`,
          ),
        );
      };

      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };

      child.on('message', onMessage);
      child.once('exit', onExit);
      child.once('error', onError);
      child.send(command);
    });
  }

  private async terminateWorker(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(forceKillTimer);
        child.off('exit', done);
        child.off('error', done);
        resolve();
      };

      const forceKillTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
        done();
      }, 6000);

      child.once('exit', done);
      child.once('error', done);

      if (child.connected) {
        try {
          child.send({ type: 'stop' } satisfies WorkerCommand);
        } catch {
          child.kill('SIGTERM');
        }
      } else {
        child.kill('SIGTERM');
      }
    });
  }

  async convertMp3ToOgg(mp3Path: string): Promise<string> {
    const outputPath = mp3Path.replace(/\.mp3$/, '.ogg');

    return new Promise((resolve, reject) => {
      ffmpeg(mp3Path)
        .toFormat('ogg')
        .on('end', () => {
          console.log('Conversion finished:', outputPath);
          resolve(outputPath);
        })
        .on('error', (err) => {
          console.error('Error during conversion:', err);
          reject(err);
        })
        .save(outputPath);
    });
  }
}
