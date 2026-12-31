import { MediaPreparer, StreamPipeline } from './media-preparer';
import { WhipMediaPublisher, WhipMediaSource } from './whip-media-publisher';

export type WorkerCommand =
  | { type: 'encode'; playUrl: string }
  | {
      type: 'prepare';
      playUrl: string;
      startOffsetSec?: number;
      hasQueuedNext?: boolean;
    }
  | { type: 'publish'; whipUrl: string; token: string }
  | {
      type: 'switch';
      playUrl: string;
      startOffsetSec?: number;
      hasQueuedNext?: boolean;
    }
  | { type: 'finish_eof' }
  | { type: 'stop' };

export type WorkerEvent =
  | { type: 'prepared'; hasVideo: boolean }
  | { type: 'started' }
  | { type: 'source_ended' }
  | { type: 'switched'; playUrl: string; hasVideo: boolean }
  | { type: 'ended'; error?: string }
  | { type: 'stopped' }
  | {
      type: 'error';
      action: 'prepare' | 'publish' | 'switch';
      message: string;
      statusCode?: number;
    };

const SOURCE_ENDED_WAIT_TIMEOUT_MS = 15_000;

let pipeline: StreamPipeline | undefined;
let publisher: WhipMediaPublisher | undefined;
let pendingStartOffsetSec = 0;
let hasQueuedNext = false;
let pendingSourceEndedResolve:
  | ((source: WhipMediaSource | null) => void)
  | undefined;
let pendingSourceEndedTimer: NodeJS.Timeout | undefined;
let shuttingDown = false;

function emit(event: WorkerEvent): void {
  if (process.connected && typeof process.send === 'function') {
    process.send(event);
  }
}

function extractStatusCode(err: unknown): number | undefined {
  const anyErr = err as any;
  const code = anyErr?.response?.status ?? anyErr?.statusCode ?? anyErr?.status;
  return typeof code === 'number' ? code : undefined;
}

function settlePendingSourceEnded(source: WhipMediaSource | null): boolean {
  if (pendingSourceEndedTimer) {
    clearTimeout(pendingSourceEndedTimer);
    pendingSourceEndedTimer = undefined;
  }
  const resolve = pendingSourceEndedResolve;
  pendingSourceEndedResolve = undefined;
  if (resolve) {
    resolve(source);
    return true;
  }
  return false;
}

async function cleanupResources(): Promise<void> {
  settlePendingSourceEnded(null);
  const activePublisher = publisher;
  const activePipeline = pipeline;
  publisher = undefined;
  pipeline = undefined;
  hasQueuedNext = false;

  if (activePublisher) {
    try {
      await activePublisher.close();
    } catch {}
  }
  if (activePipeline) {
    try {
      await activePipeline.cleanup();
    } catch {}
  }
}

async function shutdown(exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  await cleanupResources();
  emit({ type: 'stopped' });
  process.exit(exitCode);
}

process.on('message', async (msg: WorkerCommand) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'encode') {
    try {
      pipeline = await MediaPreparer.openPipeline(msg.playUrl);
      await pipeline.encoded;
      await shutdown(0);
    } catch (err) {
      console.error('[Ncc8Worker] Encoding ahead failed:', err);
      await shutdown(1);
    }
    return;
  }

  if (msg.type === 'prepare') {
    if (shuttingDown) return;
    try {
      pipeline = await MediaPreparer.openPipeline(msg.playUrl);
      pendingStartOffsetSec = Math.max(0, msg.startOffsetSec ?? 0);
      hasQueuedNext = !!msg.hasQueuedNext;
      if (shuttingDown) {
        await pipeline.cleanup().catch(() => undefined);
        pipeline = undefined;
        return;
      }
      emit({ type: 'prepared', hasVideo: pipeline.hasVideo });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      emit({
        type: 'error',
        action: 'prepare',
        message,
        statusCode: extractStatusCode(err),
      });
      await cleanupResources();
      process.exit(1);
    }
    return;
  }

  if (msg.type === 'publish') {
    if (shuttingDown) return;
    if (!pipeline) {
      emit({
        type: 'error',
        action: 'publish',
        message: 'Stream pipeline is not prepared',
      });
      return;
    }

    const activePipeline = pipeline;
    const activePublisher = new WhipMediaPublisher({
      whipUrl: msg.whipUrl,
      token: msg.token,
      audioStream: activePipeline.audioStream,
      videoStream: activePipeline.videoStream,
      startOffsetSec: pendingStartOffsetSec,
      cleanup: activePipeline.cleanup,
      onSourceEnded: async () => {
        if (shuttingDown || !hasQueuedNext) {
          return null;
        }
        hasQueuedNext = false;
        console.log(
          '[Ncc8Worker] Current source ended; requesting next track from parent for seamless switch...',
        );
        return new Promise<WhipMediaSource | null>((resolve) => {
          pendingSourceEndedResolve = resolve;
          pendingSourceEndedTimer = setTimeout(() => {
            console.warn(
              '[Ncc8Worker] Timed out waiting for next track after source_ended.',
            );
            settlePendingSourceEnded(null);
          }, SOURCE_ENDED_WAIT_TIMEOUT_MS);
          emit({ type: 'source_ended' });
        });
      },
      onEnded: (error) => {
        settlePendingSourceEnded(null);
        if (publisher === activePublisher) {
          publisher = undefined;
        }
        const remainingPipeline = pipeline;
        pipeline = undefined;
        hasQueuedNext = false;
        const cleanupPromise = remainingPipeline
          ? remainingPipeline.cleanup().catch(() => undefined)
          : Promise.resolve();
        void cleanupPromise.finally(() => {
          if (!shuttingDown) {
            emit({
              type: 'ended',
              error: error ? error.message || String(error) : undefined,
            });
            process.exit(error ? 1 : 0);
          }
        });
      },
    });
    publisher = activePublisher;

    try {
      await activePublisher.start();
      if (!shuttingDown) {
        emit({ type: 'started' });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      emit({
        type: 'error',
        action: 'publish',
        message,
        statusCode: extractStatusCode(err),
      });
      await cleanupResources();
      process.exit(1);
    }
    return;
  }

  if (msg.type === 'switch') {
    if (shuttingDown || !publisher) {
      emit({
        type: 'error',
        action: 'switch',
        message: 'No active publisher to switch source.',
      });
      return;
    }

    try {
      const nextPipeline = await MediaPreparer.openPipeline(msg.playUrl);
      if (shuttingDown || !publisher) {
        await nextPipeline.cleanup().catch(() => undefined);
        return;
      }
      hasQueuedNext = !!msg.hasQueuedNext;
      pipeline = nextPipeline;
      const nextSource: WhipMediaSource = {
        audioStream: nextPipeline.audioStream,
        videoStream: nextPipeline.videoStream,
        startOffsetSec: Math.max(0, msg.startOffsetSec ?? 0),
        cleanup: nextPipeline.cleanup,
      };
      if (!settlePendingSourceEnded(nextSource)) {
        publisher.replaceSource(nextSource);
      }
      emit({
        type: 'switched',
        playUrl: msg.playUrl,
        hasVideo: nextPipeline.hasVideo,
      });
    } catch (err) {
      settlePendingSourceEnded(null);
      const message = err instanceof Error ? err.message : String(err);
      emit({
        type: 'error',
        action: 'switch',
        message,
        statusCode: extractStatusCode(err),
      });
    }
    return;
  }

  if (msg.type === 'finish_eof') {
    hasQueuedNext = false;
    settlePendingSourceEnded(null);
    return;
  }

  if (msg.type === 'stop') {
    await shutdown(0);
  }
});

process.on('disconnect', () => {
  void shutdown(0);
});

process.on('SIGTERM', () => {
  void shutdown(0);
});

process.on('SIGINT', () => {
  void shutdown(0);
});

process.on('uncaughtException', (err) => {
  console.error('[Ncc8Worker] Uncaught exception:', err);
  void shutdown(1);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Ncc8Worker] Unhandled rejection:', reason);
  void shutdown(1);
});
