import { InjectRepository } from '@nestjs/typeorm';
import { Command } from 'src/bot/base/commandRegister.decorator';
import { DynamicMezon, User } from 'src/bot/models';
import { Repository } from 'typeorm';
import { CommandMessage } from '../../abstracts/command.abstract';
import { ChannelMessage } from 'mezon-sdk';
import { TABLE } from 'src/bot/constants/table';
import { DynamicCommandService } from 'src/bot/services/dynamic.service';
import axios from 'axios';
import { CommandStorage } from 'src/bot/base/storage';
import { EUserType } from 'src/bot/constants/configs';
import { MezonClientService } from 'src/mezon/services/client.service';

@Command('register')
export class DynamicCommand extends CommandMessage {
  constructor(
    @InjectRepository(DynamicMezon)
    private dynamicRepository: Repository<DynamicMezon>,
    private dynamicCommandService: DynamicCommandService,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    private clientService: MezonClientService,
  ) {
    super();
  }

  async execute(args: string[], message: ChannelMessage) {
    try {
      if (message.username === 'Anonymous') {
        const messageContent = "Anonymous can't use this command!";
        return this.replyMessageGenerate(
          {
            messageContent: messageContent,
            mk: [{ type: 'pre', s: 0, e: messageContent.length }],
          },
          message,
        );
      }
      const attachmentUrl = message.attachments?.[0]?.url;
      const rawOutput = args.slice(1).join(' ') || attachmentUrl;
      if (!args[0] || (!args[1] && !attachmentUrl && !['check', 'delete', 'list'].includes(args[0]))) {
        const messageContent =
          '' +
          'Command: *register commandname [url] (attach a file or provide a URL)' +
          '\n' +
          'Example: *register ncc https://ncc.asia/assets/images/logo.png' +
          '';
        return this.replyMessageGenerate(
          {
            messageContent: messageContent,
            mk: [{ type: 'pre', s: 0, e: messageContent.length }],
          },
          message,
        );
      }

      if (args[0] === 'list' && args[1] && !args[1].startsWith('http')) {
        const username = args[1];
        const findUser = await this.userRepository.findOne({
          where: [
            { clan_nick: username, user_type: EUserType.MEZON },
            { username: username, user_type: EUserType.MEZON },
          ],
        });

        if (!findUser) {
          const messageContent = 'Can not find this user!';
          return this.replyMessageGenerate(
            {
              messageContent,
              mk: [{ type: 'pre', s: 0, e: messageContent.length }],
            },
            message,
          );
        }

        const findCommand = await this.dynamicRepository.find({
          where: { userId: findUser.userId },
          select: ['command'],
        });

        const commandList = findCommand.map((item) => item.command);
        const messageContent =
          `${username} created total: ${commandList.length}` +
          '\n' +
          commandList.join(', ');

        return this.replyMessageGenerate(
          {
            messageContent,
            mk: [{ type: 'pre', s: 0, e: messageContent.length }],
          },
          message,
        );
      }
      const custCommandList =
        this.dynamicCommandService.getDynamicCommandList();
      const allCommands = CommandStorage.getAllCommands();
      const allCommandKeys = Array.from(allCommands.keys());
      if ([...allCommandKeys, ...custCommandList].includes(args[0])) {
        const messageContent = 'This command existed!';
        return this.replyMessageGenerate(
          {
            messageContent: messageContent,
            mk: [{ type: 'pre', s: 0, e: messageContent.length }],
          },
          message,
        );
      }

      if (args[0] === 'check' || args[0] === 'delete') {
        if (!args[1]) return;
        const findCommand = await this.dynamicRepository.findOne({
          where: { command: args[1] },
        });

        if (!findCommand) {
          const messageContent = '' + `Can't find command ${args[1]}` + '';
          return this.replyMessageGenerate(
            {
              messageContent,
              mk: [{ type: 'pre', s: 0, e: messageContent.length }],
            },
            message,
          );
        }

        const findUser = await this.userRepository.findOne({
          where: { userId: findCommand.userId },
        });

        if (findUser && args[0] === 'delete') {
          if (
            findUser.userId === message.sender_id ||
            message.sender_id === '1827994776956309504'
          ) {
            await this.dynamicRepository
              .createQueryBuilder()
              .delete()
              .from(DynamicMezon)
              .where('command = :command', { command: args[1] })
              .execute();
            const messageContent = '' + `Delete ${args[1]} successful!` + '';
            this.dynamicCommandService.initDynamicCommandList();
            return this.replyMessageGenerate(
              {
                messageContent,
                mk: [{ type: 'pre', s: 0, e: messageContent.length }],
              },
              message,
            );
          } else {
            const messageContent =
              '' + `You can only delete the command you created.` + '';
            return this.replyMessageGenerate(
              {
                messageContent,
                mk: [{ type: 'pre', s: 0, e: messageContent.length }],
              },
              message,
            );
          }
        }

        if (findUser && args[0] === 'check') {
          const messageContent =
            '' +
            `Id: ${findCommand.id}, name: ${findCommand.command}, author: ${findUser.username}` +
            '';
          return this.replyMessageGenerate(
            {
              messageContent,
              mk: [{ type: 'pre', s: 0, e: messageContent.length }],
            },
            message,
          );
        }
      }

      const findCommand = await this.dynamicRepository.find({
        where: { userId: message.sender_id },
      });
      if (
        findCommand?.length > 9 &&
        message.sender_id !== '1827994776956309504'
      ) {
        const messageContent =
          'You have reached the creation limit, maximum 10 custom commands. Delete some to create more!';
        return this.replyMessageGenerate(
          {
            messageContent: messageContent,
            mk: [{ type: 'pre', s: 0, e: messageContent.length }],
          },
          message,
        );
      }

      if (args[0].length > 20) {
        const messageContent = 'Command name too long, please change the name!';
        return this.replyMessageGenerate(
          {
            messageContent: messageContent,
            mk: [{ type: 'pre', s: 0, e: messageContent.length }],
          },
          message,
        );
      }
      const output = rawOutput;
      const cleanUrl = output.split('?')[0];
      const isMezonCdn = cleanUrl.includes('cdn.mezon.');
      const hlsUrl = this.buildMezonHlsUrl(cleanUrl);
      const presignFinish = (
        message.content as
          | (typeof message.content & { presign_finish?: unknown })
          | undefined
      )?.presign_finish;
      const isPresignUpload =
        !args[1] && Array.isArray(presignFinish) && presignFinish.length > 0;

      let storedUrl = isPresignUpload && hlsUrl
        ? hlsUrl
        : isMezonCdn
          ? cleanUrl
          : output;
      let checkUrl = storedUrl;
      let cdnSigQuery = '';

      if (isMezonCdn) {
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
            cdnSigQuery = cdnSig.signature.startsWith('?')
              ? cdnSig.signature.slice(1)
              : cdnSig.signature;
            checkUrl = `${storedUrl}?${cdnSigQuery}`;
          }
        } catch (sigErr) {
          console.error(
            '[RegisterCommand] Failed to generate CDN signature for validation:',
            sigErr,
          );
        }
      }

      let response;
      try {
        response = await this.headWithRetry(checkUrl);
      } catch (headErr: any) {
        if (
          hlsUrl &&
          storedUrl !== hlsUrl &&
          headErr?.response?.status === 404
        ) {
          const signedHlsUrl = cdnSigQuery ? `${hlsUrl}?${cdnSigQuery}` : hlsUrl;
          response = await this.headWithRetry(signedHlsUrl);
          storedUrl = hlsUrl;
        } else {
          throw headErr;
        }
      }

      const contentType = String(response.headers['content-type'] ?? '');
      const resolvedCleanUrl = storedUrl.split('?')[0];
      const extension = resolvedCleanUrl.split('.').pop()?.toLowerCase();
      const isImage = ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp'].includes(
        extension,
      ); // use with contentType=binary/octet-stream
      const isVideo = [
        'mp4',
        'mov',
        'avi',
        'wmv',
        'flv',
        'mkv',
        'webm',
        'm3u8',
      ].includes(extension); // use with contentType=binary/octet-stream
      const isHlsContentType =
        contentType.includes('mpegurl') || extension === 'm3u8';
      if (
        contentType.includes('image') ||
        contentType.includes('video') ||
        isHlsContentType ||
        (contentType.includes('binary/octet-stream') && (isImage || isVideo))
      ) {
        await this.dynamicRepository.insert({
          userId: message.sender_id,
          command: args[0],
          output: JSON.stringify(storedUrl),
          channelId: message.channel_id,
        });
        const messageContent = '' + '✅ Dynamic saved.' + '';
        this.dynamicCommandService.initDynamicCommandList();

        return this.replyMessageGenerate(
          {
            messageContent,
            mk: [{ type: 'pre', s: 0, e: messageContent.length }],
          },
          message,
        );
      } else {
        const messageContent = "Can't process this attachment!";
        return this.replyMessageGenerate(
          {
            messageContent: messageContent,
            mk: [{ type: 'pre', s: 0, e: messageContent.length }],
          },
          message,
        );
      }
    } catch (error) {
      const messageContent =
        'Getting an error when trying to process this attachment!';
      return this.replyMessageGenerate(
        {
          messageContent: messageContent,
          mk: [{ type: 'pre', s: 0, e: messageContent.length }],
        },
        message,
      );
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

  private async headWithRetry(url: string, maxAttempts = 5, delayMs = 3000) {
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await axios.head(url);
      } catch (error: any) {
        lastError = error;
        if (error?.response?.status !== 404 || attempt === maxAttempts) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    throw lastError;
  }
}
