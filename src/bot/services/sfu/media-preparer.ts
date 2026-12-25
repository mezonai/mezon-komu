import { spawn } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createHash } from 'crypto';
import { Logger } from '@nestjs/common';
import axios from 'axios';
import { GrowingFileStream } from './growing-file-stream';

const logger = new Logger('MediaPreparer');

const START_BUFFER_SECONDS = 5;
const OGG_PAGES_PER_SECOND = 25;
const OGG_BYTES_PER_SECOND = 16 * 1024;
const VIDEO_FRAMES_PER_SECOND = 30;

export interface StreamPipeline {
  audioStream: NodeJS.ReadableStream;
  videoStream?: NodeJS.ReadableStream;
  hasVideo: boolean;
  encoded?: Promise<void>;
  cleanup: () => Promise<void>;
}

interface MediaStreamInfo {
  hasAudio: boolean;
  audioCodec?: string;
  hasVideo: boolean;
  videoCodec?: string;
}

export function resolveBinary(name: 'ffmpeg' | 'ffprobe'): string {
  const envVar =
    name === 'ffmpeg' ? process.env.FFMPEG_PATH : process.env.FFPROBE_PATH;
  if (envVar && fs.existsSync(envVar)) {
    logger.log(`[resolveBinary] Found ${name} via ENV: ${envVar}`);
    return envVar;
  }
  if (process.platform === 'win32') {
    return `${name}.exe`;
  }
  // Prioritize system package (/usr/bin) over static binary because static musl/GnuTLS builds
  // (like johnvansickle static builds) can segfault (SIGSEGV 139) on HTTPS network requests on Linux.
  const linuxPath = `/usr/bin/${name}`;
  if (fs.existsSync(linuxPath)) {
    logger.log(`[resolveBinary] Found ${name} via system path: ${linuxPath}`);
    return linuxPath;
  }
  // Fallback to static binaries from node_modules if system binary is missing
  try {
    if (name === 'ffmpeg') {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const ffmpegStatic = require('ffmpeg-static');
      if (ffmpegStatic && fs.existsSync(ffmpegStatic)) {
        logger.log(`[resolveBinary] Found ffmpeg via ffmpeg-static fallback: ${ffmpegStatic}`);
        return ffmpegStatic;
      }
    } else if (name === 'ffprobe') {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const ffprobeStatic = require('ffprobe-static');
      if (ffprobeStatic?.path && fs.existsSync(ffprobeStatic.path)) {
        logger.log(`[resolveBinary] Found ffprobe via ffprobe-static fallback: ${ffprobeStatic.path}`);
        return ffprobeStatic.path;
      }
    }
  } catch (err) {
    logger.warn(`[resolveBinary] Error finding static fallback for ${name}:`, err);
  }
  logger.warn(`[resolveBinary] Could not find ${name} at /usr/bin/${name} or static packages. Falling back to '${name}'.`);
  return name;
}

export class MediaPreparer {
  private static tempDir = path.join(os.tmpdir(), 'komu_media_temp');

  static clearCache(): number {
    if (!fs.existsSync(this.tempDir)) return 0;
    let removed = 0;
    for (const entry of fs.readdirSync(this.tempDir)) {
      if (entry.endsWith('.part')) continue;
      const fullPath = path.join(this.tempDir, entry);
      try {
        if (fs.statSync(fullPath).isFile()) {
          fs.unlinkSync(fullPath);
          removed++;
        }
      } catch (err) {
        logger.warn(`[MediaPreparer] Failed to remove cache file ${entry}:`, err);
      }
    }
    logger.log(`[MediaPreparer] Cleared ${removed} cached media file(s) from ${this.tempDir}.`);
    return removed;
  }

  static async openPipeline(urlOrPath: string): Promise<StreamPipeline> {
    if (!fs.existsSync(this.tempDir)) {
      fs.mkdirSync(this.tempDir, { recursive: true });
    }

    const cleanUrl = urlOrPath.split('?')[0];
    const isVideoExtension = /\.(mp4|mov|mkv|webm|avi|flv|m3u8)$/i.test(cleanUrl);
    const urlHash = createHash('md5').update(`v5:${cleanUrl}`).digest('hex');
    const oggFinalPath = path.join(this.tempDir, `${urlHash}.ogg`);
    const h264FinalPath = path.join(this.tempDir, `${urlHash}.h264`);

    // Automatically purge broken audio-only cache for video files on prod/dev
    if (isVideoExtension && fs.existsSync(oggFinalPath) && !fs.existsSync(h264FinalPath)) {
      try {
        fs.unlinkSync(oggFinalPath);
      } catch {}
    }

    // 1. Check if complete cached files already exist on disk
    // If media is a video format, only use cache when both audio (.ogg) and video (.h264) are present.
    if (fs.existsSync(oggFinalPath) && (!isVideoExtension || fs.existsSync(h264FinalPath))) {
      const hasCachedVideo = fs.existsSync(h264FinalPath);
      logger.log(
        `Using cached media files for ${cleanUrl} (hasVideo=${hasCachedVideo}). Instant 0ms playback!`,
      );
      const audioStream = fs.createReadStream(oggFinalPath);
      const videoStream = hasCachedVideo
        ? fs.createReadStream(h264FinalPath)
        : undefined;

      return {
        audioStream,
        videoStream,
        hasVideo: hasCachedVideo,
        cleanup: async () => {
          audioStream.destroy();
          videoStream?.destroy();
        },
      };
    }

    // 2. Probe media codecs directly from source
    logger.log(`Probing media codecs from URL: ${cleanUrl}...`);
    const info = await this.probeMediaInfo(urlOrPath);
    logger.log(
      `Media probe result: audio=${info.audioCodec || 'none'} video=${info.videoCodec || 'none'}`,
    );

    // 3. Fast path: Audio-only Opus can stream directly from HTTP (0% CPU, 0ms latency)
    if (!info.hasVideo && info.audioCodec === 'opus' && /^https?:\/\//i.test(urlOrPath)) {
      logger.log(
        'Audio is already Opus (no video). Streaming directly via HTTP without transcoding.',
      );
      const res = await axios.get(urlOrPath, { responseType: 'stream' });
      const audioStream = res.data as NodeJS.ReadableStream;

      return {
        audioStream,
        videoStream: undefined,
        hasVideo: false,
        cleanup: async () => {
          (audioStream as any)?.destroy?.();
        },
      };
    }

    // 4. Real-time Growing File Pipeline (Mezube architecture: .part files on disk)
    const oggPartPath = `${oggFinalPath}.part`;
    const h264PartPath = `${h264FinalPath}.part`;

    // Clean up any stale partial files from prior runs
    try {
      if (fs.existsSync(oggPartPath)) fs.unlinkSync(oggPartPath);
      if (fs.existsSync(h264PartPath)) fs.unlinkSync(h264PartPath);
    } catch { }

    const isHlsInput = /^https?:\/\/.*\.m3u8(\?|$)/i.test(urlOrPath);
    const hlsFmp4Segments = isHlsInput
      ? await this.resolveHlsFmp4Segments(urlOrPath)
      : null;

    const ffmpegArgs: string[] = ['-y'];
    if (hlsFmp4Segments) {
      logger.log(
        `[MediaPreparer] Streaming ${hlsFmp4Segments.length} fMP4 HLS segments via stdin pipe.`,
      );
      ffmpegArgs.push(
        '-analyzeduration', '10000000',
        '-probesize', '16000000',
        '-f', 'mp4',
        '-i', 'pipe:0',
      );
    } else {
      if (/^https?:\/\//i.test(urlOrPath)) {
        if (isHlsInput) {
          ffmpegArgs.push(
            '-reconnect', '1',
            '-reconnect_streamed', '1',
            '-reconnect_delay_max', '5',
            '-analyzeduration', '10000000',
            '-probesize', '16000000',
          );
        } else {
          ffmpegArgs.push(
            '-reconnect', '1',
            '-reconnect_streamed', '1',
            '-reconnect_at_eof', '1',
            '-reconnect_delay_max', '5',
            '-multiple_requests', '1',
          );
        }
      }
      ffmpegArgs.push('-i', urlOrPath);
    }
    ffmpegArgs.push(
      '-map', '0:a:0?',
      '-af', 'aresample=async=1:first_pts=0',
      '-c:a', 'libopus',
      '-b:a', '128k',
      '-ar', '48000',
      '-ac', '2',
      '-page_duration', '40000',
      '-flush_packets', '1',
      '-f', 'ogg',
      oggPartPath,
    );

    if (info.hasVideo) {
      ffmpegArgs.push(
        '-map', '0:v:0',
        '-vf', 'fps=30:start_time=0,scale=1280:720:force_original_aspect_ratio=decrease:out_color_matrix=bt709:out_range=tv,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
        '-pix_fmt', 'yuv420p',
        '-colorspace', 'bt709',
        '-color_primaries', 'bt709',
        '-color_trc', 'bt709',
        '-color_range', 'tv',
        '-c:v', 'libx264',
        '-preset', 'ultrafast',
        '-threads', '2',
        '-tune', 'zerolatency',
        '-profile:v', 'baseline',
        '-level:v', '4.0',
        '-bf', '0',
        '-g', '60',
        '-keyint_min', '60',
        '-sc_threshold', '0',
        '-b:v', '1000k',
        '-maxrate', '1200k',
        '-bufsize', '600k',
        '-x264-params', 'repeat-headers=1',
        '-bsf:v', 'h264_metadata=aud=insert',
        '-flush_packets', '1',
        '-f', 'h264',
        h264PartPath,
      );
    }

    logger.log(`Launching background FFmpeg encode process...`);
    const ffmpegBin = resolveBinary('ffmpeg');
    logger.log(`[MediaPreparer] Using ffmpeg binary: ${ffmpegBin}`);
    const proc = spawn(ffmpegBin, ffmpegArgs);
    const hlsAbortController = hlsFmp4Segments ? new AbortController() : null;
    const killWithWorker = () => {
      hlsAbortController?.abort();
      proc.kill('SIGKILL');
    };
    process.once('exit', killWithWorker);
    proc.once('close', () => {
      hlsAbortController?.abort();
      process.off('exit', killWithWorker);
    });

    if (hlsFmp4Segments && hlsAbortController && proc.stdin) {
      proc.stdin.on('error', () => { });
      void this.feedHlsSegmentsToStdin(
        hlsFmp4Segments,
        proc.stdin,
        hlsAbortController.signal,
      ).catch((feedErr) => {
        if (!hlsAbortController.signal.aborted) {
          logger.error('[MediaPreparer] HLS segment feed failed:', feedErr);
          try {
            proc.stdin?.destroy(feedErr);
          } catch { }
        }
      });
    }

    let isFinished = false;
    let procError: Error | null = null;
    let lastStderr = '';

    proc.stderr.on('data', (d) => {
      const chunk = d.toString();
      lastStderr = (lastStderr + chunk).slice(-2000);
    });

    const writerPromise = new Promise<void>((resolve, reject) => {
      proc.on('close', (code, signal) => {
        isFinished = true;
        if (code === 0) {
          logger.log(`FFmpeg encode completed successfully for ${cleanUrl}.`);
          try {
            if (fs.existsSync(oggPartPath)) {
              fs.renameSync(oggPartPath, oggFinalPath);
            }
            if (info.hasVideo && fs.existsSync(h264PartPath)) {
              fs.renameSync(h264PartPath, h264FinalPath);
            }
          } catch (renameErr) {
            logger.warn('Failed to rename completed part files to final cache:', renameErr);
          }
          resolve();
        } else if (!proc.killed) {
          procError = new Error(`FFmpeg exited with code ${code ?? signal}: ${lastStderr.trim()}`);
          logger.error(`[MediaPreparer] ${procError.message}`);
          reject(procError);
        } else {
          logger.log('[MediaPreparer] FFmpeg process killed.');
          resolve();
        }
      });

      proc.on('error', (err) => {
        isFinished = true;
        procError = err;
        logger.error('[MediaPreparer] FFmpeg process spawn/runtime error:', err);
        reject(err);
      });
    });

    // Don't let unhandled rejections crash node if pipeline was already opened
    writerPromise.catch(() => { });

    // 5. Wait for initial header markers before starting playback (Mezube WaitUntilPlayable pattern)
    logger.log(`Buffering initial media chunks...`);
    await this.waitUntilPlayable(
      oggPartPath,
      info.hasVideo ? h264PartPath : null,
      () => isFinished,
      () => procError,
    );
    logger.log(`Initial buffer ready. Opening GrowingFileStream readers.`);

    const audioStream = GrowingFileStream.open(
      fs.existsSync(oggPartPath) ? oggPartPath : oggFinalPath,
      () => isFinished,
      () => procError,
    );

    const videoStream = info.hasVideo
      ? GrowingFileStream.open(
          fs.existsSync(h264PartPath) ? h264PartPath : h264FinalPath,
        () => isFinished,
        () => procError,
      )
      : undefined;

    return {
      audioStream,
      videoStream,
      hasVideo: info.hasVideo,
      encoded: writerPromise,
      cleanup: async () => {
        hlsAbortController?.abort();
        try {
          proc.kill('SIGKILL');
        } catch { }
        audioStream.destroy();
        videoStream?.destroy();
        try {
          if (fs.existsSync(oggPartPath)) fs.unlinkSync(oggPartPath);
          if (info.hasVideo && fs.existsSync(h264PartPath)) fs.unlinkSync(h264PartPath);
        } catch { }
      },
    };
  }

  private static async resolveHlsFmp4Segments(
    playlistUrl: string,
  ): Promise<string[] | null> {
    try {
      const { data } = await axios.get<string>(playlistUrl, {
        responseType: 'text',
        timeout: 15000,
      });
      if (typeof data !== 'string' || !data.includes('#EXTM3U')) return null;
      if (data.includes('#EXT-X-STREAM-INF')) return null;

      const mapMatch = data.match(/#EXT-X-MAP:[^\r\n]*URI="([^"]+)"/);
      if (!mapMatch?.[1]) return null;

      const initUrl = new URL(mapMatch[1], playlistUrl).toString();
      const segmentUrls: string[] = [];
      for (const rawLine of data.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        segmentUrls.push(new URL(line, playlistUrl).toString());
      }

      if (segmentUrls.length === 0) return null;
      return [initUrl, ...segmentUrls];
    } catch (err) {
      logger.warn(
        `[MediaPreparer] Failed to parse HLS playlist for pipe streaming, falling back to direct ffmpeg input:`,
        err,
      );
      return null;
    }
  }

  private static async feedHlsSegmentsToStdin(
    segmentUrls: string[],
    stdin: NodeJS.WritableStream,
    signal: AbortSignal,
  ): Promise<void> {
    for (const segUrl of segmentUrls) {
      if (signal.aborted || (stdin as any).destroyed) return;

      let segmentBuf: Buffer | null = null;
      let lastErr: unknown;
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (signal.aborted || (stdin as any).destroyed) return;
        try {
          const res = await axios.get<ArrayBuffer>(segUrl, {
            responseType: 'arraybuffer',
            signal,
            timeout: 30000,
          });
          segmentBuf = Buffer.from(res.data);
          break;
        } catch (err) {
          lastErr = err;
          if (signal.aborted || (stdin as any).destroyed) return;
          if (attempt < 3) {
            await new Promise((r) => setTimeout(r, attempt * 1000));
          }
        }
      }
      if (!segmentBuf) {
        throw lastErr ?? new Error(`Failed to fetch HLS segment: ${segUrl}`);
      }
      if (signal.aborted || (stdin as any).destroyed) return;

      if (!stdin.write(segmentBuf)) {
        await once(stdin, 'drain', { signal });
      }
    }
    if (!signal.aborted && !(stdin as any).destroyed) {
      stdin.end();
    }
  }

  private static async waitUntilPlayable(
    oggPath: string,
    h264Path: string | null,
    isFinished: () => boolean,
    getError: () => Error | null,
    timeoutMs = 60000,
  ): Promise<void> {
    const start = Date.now();
    let lastLogTime = 0;
    while (!isFinished()) {
      const err = getError();
      if (err) {
        logger.error('[MediaPreparer] waitUntilPlayable error:', err);
        throw err;
      }

      const oggMarkers = this.countMarkers(oggPath, Buffer.from('OggS'));
      const h264Markers = h264Path
        ? this.countMarkers(h264Path, Buffer.from([0, 0, 1, 9]))
        : 0;

      // In Ogg Opus, Page 1 is OpusHead, Page 2 is OpusTags, and audio data starts from Page 3.
      // With -page_duration 40000, pages are written in fine 40ms grains (~2 packets per page).
      const oggOk =
        oggMarkers >= START_BUFFER_SECONDS * OGG_PAGES_PER_SECOND ||
        (fs.existsSync(oggPath) &&
          fs.statSync(oggPath).size >=
            START_BUFFER_SECONDS * OGG_BYTES_PER_SECOND);
      const h264Ok =
        !h264Path ||
        h264Markers >= START_BUFFER_SECONDS * VIDEO_FRAMES_PER_SECOND;

      if (oggOk && h264Ok) {
        logger.log(
          `[MediaPreparer] Playable buffer ready in ${Date.now() - start}ms (oggMarkers=${oggMarkers}, h264Markers=${h264Markers})`,
        );
        return;
      }

      const now = Date.now();
      if (now - lastLogTime > 2000) {
        lastLogTime = now;
        const oggSize = fs.existsSync(oggPath) ? fs.statSync(oggPath).size : 0;
        logger.log(
          `[MediaPreparer] Buffering... elapsed=${now - start}ms, oggMarkers=${oggMarkers} (size=${oggSize}B), h264Markers=${h264Markers}${h264Path ? `/${START_BUFFER_SECONDS * VIDEO_FRAMES_PER_SECOND}` : ''}`,
        );
      }

      if (Date.now() - start > timeoutMs) {
        const oggSize = fs.existsSync(oggPath) ? fs.statSync(oggPath).size : 0;
        const timeoutErr = new Error(
          `Media was not playable in time (${timeoutMs}ms). OGG size: ${oggSize}B (markers: ${oggMarkers}), H264 markers: ${h264Markers}`,
        );
        logger.error(`[MediaPreparer] ${timeoutErr.message}`);
        throw timeoutErr;
      }

      await new Promise((r) => setTimeout(r, 60));
    }

    const finalErr = getError();
    if (finalErr) throw finalErr;
  }

  private static countMarkers(filePath: string, marker: Buffer): number {
    if (!fs.existsSync(filePath)) return 0;
    try {
      const fd = fs.openSync(filePath, 'r');
      const stat = fs.fstatSync(fd);
      const readLen = Math.min(stat.size, 8 * 1024 * 1024);
      const buf = Buffer.alloc(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);

      let count = 0;
      let pos = 0;
      while (pos < bytesRead) {
        const idx = buf.indexOf(marker, pos);
        if (idx === -1) break;
        count++;
        pos = idx + marker.length;
      }
      return count;
    } catch {
      return 0;
    }
  }

  private static probeMediaInfo(urlOrPath: string): Promise<MediaStreamInfo> {
    return new Promise((resolve) => {
      const isVideoExtension = /\.(mp4|mov|mkv|webm|avi|flv|m3u8)(\?|$)/i.test(urlOrPath);
      const fallbackResult: MediaStreamInfo = {
        hasAudio: true,
        hasVideo: isVideoExtension,
      };

      const ffprobeBin = resolveBinary('ffprobe');
      logger.log(`[MediaPreparer] Probing codecs with ffprobe (${ffprobeBin})...`);
      const proc = spawn(ffprobeBin, [
        '-v', 'error',
        '-reconnect', '1',
        '-reconnect_streamed', '1',
        '-reconnect_delay_max', '5',
        '-show_entries', 'stream=codec_type,codec_name',
        '-of', 'json',
        urlOrPath,
      ]);
      let out = '';
      let errOut = '';
      const timer = setTimeout(() => {
        logger.warn(
          `[MediaPreparer] ffprobe timed out after 15000ms. Fallback to (hasVideo=${isVideoExtension}).`,
        );
        try {
          proc.kill('SIGKILL');
        } catch { }
        resolve(fallbackResult);
      }, 15000);

      proc.stdout.on('data', (d) => (out += d.toString()));
      proc.stderr.on('data', (d) => (errOut += d.toString()));
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          logger.warn(
            `[MediaPreparer] ffprobe exited with code ${code}. Stderr: ${errOut.trim()}. Fallback to (hasVideo=${isVideoExtension}).`,
          );
          return resolve(fallbackResult);
        }
        try {
          const parsed = JSON.parse(out);
          const streams: Array<{ codec_type?: string; codec_name?: string }> =
            parsed.streams || [];
          const audio = streams.find((s) => s.codec_type === 'audio');
          const video = streams.find((s) => s.codec_type === 'video');

          logger.log(
            `[MediaPreparer] Probe success: audio=${audio?.codec_name || 'none'}, video=${video?.codec_name || 'none'}`,
          );
          resolve({
            hasAudio: !!audio || true,
            audioCodec: audio?.codec_name?.toLowerCase(),
            hasVideo: !!video || isVideoExtension,
            videoCodec: video?.codec_name?.toLowerCase(),
          });
        } catch (jsonErr) {
          logger.warn(
            `[MediaPreparer] Could not parse ffprobe output: ${jsonErr}. Fallback to (hasVideo=${isVideoExtension}).`,
          );
          resolve(fallbackResult);
        }
      });
      proc.on('error', (err) => {
        clearTimeout(timer);
        logger.error('[MediaPreparer] ffprobe process spawn error:', err);
        resolve(fallbackResult);
      });
    });
  }
}
