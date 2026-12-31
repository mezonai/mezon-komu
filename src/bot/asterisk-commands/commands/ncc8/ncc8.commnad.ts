import { ChannelMessage } from 'mezon-sdk';
import { Command } from 'src/bot/base/commandRegister.decorator';
import { CommandMessage } from '../../abstracts/command.abstract';
import { ClientConfigService } from 'src/bot/config/client-config.service';
import { AxiosClientService } from 'src/bot/services/axiosClient.services';
import { MezonClientService } from 'src/mezon/services/client.service';
import { FFmpegService } from 'src/bot/services/ffmpeg.service';
import { Ncc8 } from 'src/bot/models';
import { Repository } from 'typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { EmbedProps } from 'src/bot/constants/configs';
import { getRandomColor } from 'src/bot/utils/helper';
import path from 'path';
import { NCC8Service } from 'src/bot/services/ncc8.services';
import { Ncc8ScheduleConfigService } from 'src/bot/services/ncc8ScheduleConfig.service';
import { Cron } from '@nestjs/schedule';

@Command('ncc8')
export class Ncc8Command extends CommandMessage {
  constructor(
    private clientConfigService: ClientConfigService,
    private axiosClientService: AxiosClientService,
    private clientService: MezonClientService,
    private ffmpegService: FFmpegService,
    @InjectRepository(Ncc8)
    private ncc8Data: Repository<Ncc8>,
    private ncc8Service: NCC8Service,
    private ncc8ScheduleConfigService: Ncc8ScheduleConfigService,
  ) {
    super();
  }

  @Cron('11 12 * * *', { timeZone: 'Asia/Ho_Chi_Minh' })
  async stopNCC8Schedule() {
    const vietnamDate = new Date(Date.now() + 7 * 60 * 60 * 1000);
    if (
      !this.ncc8ScheduleConfigService.isPlaybackWeekday(
        vietnamDate.getUTCDay(),
      )
    ) {
      return;
    }

    await this.ncc8Service.stopNcc8();
  }

  async execute(args: string[], message: ChannelMessage) {
    if (
      ![
        '1827994776956309504',
        '1779815181480628224',
        '1820647107783036928',
        '1835567711413866496',
      ].includes(message.sender_id)
    ) {
      console.warn(
        `[Ncc8Command] Sender ${message.sender_id} is not in authorized whitelist. Ignored.`,
      );
      return;
    }

    switch (args[0]) {
      case 'play':
        return this.handlePlay(args, message);
      case 'playcd':
        return this.handlePlayCountdown(args, message);
      case 'stop':
        return this.handleStop();
      case 'add':
        return this.handleAdd(args, message);
      case 'toggleactive':
        return this.handleToggleActive(args, message);
      case 'playlist':
        return this.handlePlaylist(args, message);
      // case 'summary':
      //   return this.handleSummary(args, message);
      default:
        return this.replyHelp(message);
    }
  }

  private async handlePlay(args: string[], message: ChannelMessage) {
    const ncc8 = await this.resolvePlayTarget(args[1], message);
    if ('reply' in ncc8) {
      return ncc8.reply;
    }

    const textContent = 'Go to #ncc8-radio';

    try {
      console.log(`[Ncc8Command] Calling ncc8Service.playNcc8...`);
      const result = await this.ncc8Service.playNcc8(ncc8.url, ncc8.channelId);
      console.log(`[Ncc8Command] ncc8Service.playNcc8 completed:`, result);
      if (result.status === 'waiting_conflict') {
        return this.replyText(
          `⏳ Phòng #ncc8-radio đang có người stream (409 Conflict). Bot đang tự động chờ để phát NCC8 ${ncc8.ncc8Id} ngay khi phòng trống.`,
          message,
        );
      }
    } catch (error) {
      console.error('[Ncc8Command] Failed to publish NCC8 through SFU:', error);
      return this.replyText(
        `❌ Cannot connect NCC8 to the Mezon SFU: ${(error as any)?.message || error}`,
        message,
      );
    }
    return this.replyMessageGenerate(
      {
        messageContent: textContent,
        hg: [
          {
            channelId: this.clientConfigService.ncc8ChannelId,
            clanId: this.clientConfigService.clandNccId,
            channelLabel: 'ncc8-radio',
            channelType: 6,
            s: 6,
            e: textContent.length + 1,
          },
        ],
      },
      message,
    );
  }

  private async handlePlayCountdown(args: string[], message: ChannelMessage) {
    const ncc8 = await this.resolvePlayTarget(args[1], message);
    if ('reply' in ncc8) {
      return ncc8.reply;
    }

    const textContent = 'Go to #ncc8-radio';

    try {
      console.log(`[Ncc8Command] Calling ncc8Service.playNcc8WithCountdown...`);
      const result = await this.ncc8Service.playNcc8WithCountdown(
        ncc8.url,
        ncc8.channelId,
        { alignTo1130IfBeforeWindow: true },
      );
      console.log(
        `[Ncc8Command] ncc8Service.playNcc8WithCountdown completed:`,
        result,
      );
      if (result.status === 'waiting_conflict') {
        return this.replyText(
          `⏳ Phòng #ncc8-radio đang có người stream (409 Conflict). Bot đang tự động chờ để phát countdown + NCC8 ${ncc8.ncc8Id} ngay khi phòng trống.`,
          message,
        );
      }
    } catch (error) {
      console.error(
        '[Ncc8Command] Failed to publish NCC8 countdown through SFU:',
        error,
      );
      return this.replyText(
        `❌ Cannot connect NCC8 to the Mezon SFU: ${(error as any)?.message || error}`,
        message,
      );
    }
    return this.replyMessageGenerate(
      {
        messageContent: textContent,
        hg: [
          {
            channelId: this.clientConfigService.ncc8ChannelId,
            clanId: this.clientConfigService.clandNccId,
            channelLabel: 'ncc8-radio',
            channelType: 6,
            s: 6,
            e: textContent.length + 1,
          },
        ],
      },
      message,
    );
  }

  private async resolvePlayTarget(
    rawId: string | undefined,
    message: ChannelMessage,
  ): Promise<Ncc8 | { reply: any }> {
    const ncc8Id = rawId ? Number(rawId) : undefined;

    if (rawId && (!Number.isInteger(ncc8Id) || ncc8Id <= 0)) {
      return {
        reply: this.replyText(
          '❌ NCC8 ID must be a positive integer.',
          message,
        ),
      };
    }

    const ncc8 = await this.ncc8Data.findOne({
      where: rawId ? { ncc8Id, isActive: true } : { isActive: true },
      order: rawId ? { id: 'DESC' } : { ncc8Id: 'DESC', id: 'DESC' },
    });

    console.log('[Ncc8Command] resolvePlayTarget found entry:', {
      requestedId: rawId,
      found: !!ncc8,
      id: ncc8?.id,
      ncc8Id: ncc8?.ncc8Id,
      url: ncc8?.url?.split('?')[0],
      hasSignature: !!ncc8?.url?.includes('?'),
    });

    if (!ncc8?.url) {
      const notFoundMessage = rawId
        ? `❌ NCC8 ${ncc8Id} not found.`
        : '❌ No active NCC8 found.';
      return { reply: this.replyText(notFoundMessage, message) };
    }

    return ncc8;
  }

  private async handleStop() {
    await this.ncc8Service.stopNcc8();
  }

  private async handleAdd(args: string[], message: ChannelMessage) {
    if (!args[1]) return this.replyHelp(message);

    const ncc8Id = Number(args[1]);
    const urlArg = args[2]?.trim();
    const attachment = message.attachments?.[0];

    if (!Number.isInteger(ncc8Id) || ncc8Id <= 0) {
      return this.replyText('❌ NCC8 ID must be a positive integer.', message);
    }

    const activeNcc8Exists = await this.ncc8Data.exists({
      where: { ncc8Id, isActive: true },
    });

    if (activeNcc8Exists) {
      return this.replyText(`❌ NCC8 ${ncc8Id} is already active.`, message);
    }

    let rawUrl: string;
    let fileName: string;

    if (urlArg) {
      if (!this.isValidHttpUrl(urlArg)) {
        return this.replyText('❌ Invalid media URL.', message);
      }
      rawUrl = urlArg;
      fileName = this.extractFileNameFromUrl(urlArg, ncc8Id);
    } else if (attachment?.url && attachment?.filename) {
      rawUrl = attachment.url;
      fileName = attachment.filename;
    } else {
      return this.replyText(
        '❌ Please attach an NCC8 media file or provide a URL.',
        message,
      );
    }

    const cleanUrl = rawUrl.split('?')[0];
    const isMezonCdn = cleanUrl.includes('cdn.mezon.');
    const isHlsUrl =
      cleanUrl.includes('/hls/') || /\.m3u8$/i.test(cleanUrl);
    const hlsUrl = this.buildMezonHlsUrl(cleanUrl);
    const presignFinish = (
      message.content as (typeof message.content & { presign_finish?: unknown }) | undefined
    )?.presign_finish;
    const isPresignUpload =
      !urlArg && Array.isArray(presignFinish) && presignFinish.length > 0;

    let storedUrl = isMezonCdn ? cleanUrl : rawUrl;
    let fileUrl = rawUrl;

    if (isPresignUpload && hlsUrl) {
      storedUrl = hlsUrl;
      fileUrl = hlsUrl;
    } else if (isMezonCdn && !isHlsUrl) {
      let fileChannelId = message.channel_id;
      try {
        const parts = new URL(cleanUrl).pathname.split('/').filter(Boolean);
        if (parts.length >= 2 && /^\d+$/.test(parts[1])) {
          fileChannelId = parts[1];
        }
      } catch {}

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
          fileUrl = `${cleanUrl}?${sig}`;
        } else {
          return this.replyText(
            '❌ Cannot generate CDN signature for the audio.',
            message,
          );
        }
      } catch (error) {
        console.error(
          'Failed to generate CDN signature for NCC8 attachment:',
          error,
        );
        return this.replyText(
          '❌ Cannot generate CDN signature for the audio.',
          message,
        );
      }
    }

    try {
      let codecInfo: { video: string; audio: string };
      try {
        codecInfo = await this.getVideoCodecInfoWithRetry(fileUrl);
      } catch (error) {
        const errMsg =
          error instanceof Error ? error.message : String(error ?? '');
        if (
          hlsUrl &&
          fileUrl !== hlsUrl &&
          /404|not found/i.test(errMsg)
        ) {
          codecInfo = await this.getVideoCodecInfoWithRetry(hlsUrl);
          storedUrl = hlsUrl;
        } else {
          throw error;
        }
      }
      if (!codecInfo.audio && !codecInfo.video) {
        return this.replyText(
          '❌ Cannot detect audio or video stream in the media file.',
          message,
        );
      }
    } catch (error) {
      console.error('Failed to read NCC8 media codec:', error);
      return this.replyText(
        '❌ Cannot read the media codec.',
        message,
      );
    }

    await this.ncc8Data.insert({
      ncc8Id,
      url: storedUrl,
      fileName,
      author: message.username,
      isActive: true,
      channelId: message.channel_id,
    });

    return this.replyText(`✅ NCC8 ${ncc8Id} added successfully.`, message);
  }

  private async handleToggleActive(args: string[], message: ChannelMessage) {
    if (!args[1]) return this.replyHelp(message);

    const id = Number(args[1]);

    if (!Number.isInteger(id) || id <= 0) {
      return this.replyText('❌ ID must be a positive integer.', message);
    }

    const ncc8 = await this.ncc8Data.findOne({
      where: { id },
    });

    if (!ncc8) {
      return this.replyText(`❌ NCC8 with ID ${id} not found.`, message);
    }

    ncc8.isActive = !ncc8.isActive;
    await this.ncc8Data.save(ncc8);

    return this.replyText(
      `✅ Id: ${id}. Ncc8 số ${ncc8.ncc8Id} is now ${
        ncc8.isActive ? 'active' : 'inactive'
      }.`,
      message,
    );
  }

  private async handlePlaylist(args: string[], message: ChannelMessage) {
    const isInactivePlaylist = args[1]?.toLowerCase() === 'inactive';
    const ncc8Playlist = await this.ncc8Data.find({
      where: { isActive: !isInactivePlaylist },
      order: { ncc8Id: 'DESC', id: 'DESC' },
    });

    if (ncc8Playlist.length === 0) {
      return this.replyText(
        isInactivePlaylist
          ? 'Không có NCC8 inactive nào'
          : 'Không có NCC8 active nào',
        message,
      );
    }

    const listReplyMessage = [];
    for (let i = 0; i < Math.ceil(ncc8Playlist.length / 50); i += 1) {
      const playlistPage = ncc8Playlist.slice(i * 50, (i + 1) * 50);
      const messageContent =
        `Danh sách NCC8 ${isInactivePlaylist ? 'inactive' : 'active'}\n` +
        playlistPage
          .map(
            (item) =>
              `Id: ${item.id}. Ncc8 số ${item.ncc8Id}. ${
                isInactivePlaylist
                  ? `(*ncc8 toggleactive ${item.id})`
                  : `(*ncc8 play ${item.ncc8Id}) (*ncc8 toggleactive ${item.id})`
              }`,
          )
          .join('\n');
      listReplyMessage.push(this.replyText(messageContent, message));
    }

    return listReplyMessage;
  }

  private async handleSummary(args: string[], message: ChannelMessage) {
    try {
      const res = await this.axiosClientService.get(
        `${process.env.NCC8_API}/ncc8/episode/${args[1]}`,
      );
      if (!res || !res?.data?.url) {
        return this.replyText('NCC8 not found', message);
      }

      const waitingMessage = 'Summarizing...';
      this.clientService.sendMessage(
        this.replyMessageGenerate(
          {
            messageContent: waitingMessage,
            mk: [{ type: 'pre', s: 0, e: waitingMessage.length }],
          },
          message,
        ),
      );

      const fileName = path.basename(res.data.url);
      const { data } = await this.axiosClientService.post(
        process.env.NCC8_SUMARY_API,
        {
          file_name: fileName,
        },
      );
      const embed: EmbedProps[] = [
        {
          color: getRandomColor(),
          title: `NCC8 SUMARY SỐ ${args[1]}`,
          description: `${data?.response}`,
          timestamp: new Date().toISOString(),
          footer: {
            text: 'Powered by Mezon',
            icon_url:
              'https://play-lh.googleusercontent.com/bsmWP6NITo2u0FFQC8nD_K-pEX3tKPjItUAK85ccOI4Bq2qdhxdKBPHtbSJqrQDgrr0Bc-SXipyqpUsIposl=w480-h960-rw',
          },
        },
      ];
      return this.replyMessageGenerate({ embed }, message);
    } catch (error) {
      return this.replyText(
        'Ncc8 not found or getting error when trying summary!',
        message,
      );
    }
  }

  private isValidHttpUrl(value: string): boolean {
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }

  private extractFileNameFromUrl(rawUrl: string, ncc8Id: number): string {
    try {
      const segments = new URL(rawUrl).pathname
        .split('/')
        .filter(Boolean)
        .map((segment) => decodeURIComponent(segment));
      if (segments.length === 0) return `ncc8_${ncc8Id}`;
      const last = segments[segments.length - 1];
      if (/\.m3u8$/i.test(last) && segments.length >= 2) {
        return segments[segments.length - 2];
      }
      return last;
    } catch {
      return `ncc8_${ncc8Id}`;
    }
  }

  private buildMezonHlsUrl(cleanUrl: string): string | null {
    try {
      const parsed = new URL(cleanUrl);
      if (!parsed.hostname.includes('cdn.mezon.')) return null;
      if (
        parsed.pathname.startsWith('/hls/') ||
        parsed.pathname.endsWith('.m3u8')
      ) {
        return null;
      }
      if (!/\.(mp4|mov|mkv|webm|avi|flv)$/i.test(parsed.pathname)) {
        return null;
      }
      return `${parsed.origin}/hls${parsed.pathname}/index.m3u8`;
    } catch {
      return null;
    }
  }

  private async getVideoCodecInfoWithRetry(
    fileUrl: string,
    maxAttempts = 5,
    delayMs = 3000,
  ) {
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await this.ffmpegService.getVideoCodecInfo(fileUrl);
      } catch (error) {
        lastError = error;
        const message =
          error instanceof Error ? error.message : String(error ?? '');
        const isNotFound = /404|not found/i.test(message);
        if (!isNotFound || attempt === maxAttempts) {
          throw error;
        }
        console.warn(
          `[Ncc8Command] ffprobe got 404 (attempt ${attempt}/${maxAttempts}), retrying in ${delayMs}ms...`,
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    throw lastError;
  }

  private replyHelp(message: ChannelMessage) {
    const messageContent =
      'Commands:\n' +
      '*ncc8 play [ID]\n' +
      '*ncc8 playcd [ID] (countdown 2m + play)\n' +
      '*ncc8 add ID [URL] (attach a file or provide a URL)\n' +
      '*ncc8 playlist\n' +
      '*ncc8 playlist inactive\n' +
      '*ncc8 toggleactive DATABASE_ID\n' +
      '*ncc8 stop\n' +
      'Example: *ncc8 play 190';
    return this.replyText(messageContent, message);
  }

  private replyText(messageContent: string, message: ChannelMessage) {
    return this.replyMessageGenerate(
      {
        messageContent,
        mk: [{ type: 'pre', s: 0, e: messageContent.length }],
      },
      message,
    );
  }
}
