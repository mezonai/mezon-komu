import { Injectable } from '@nestjs/common';
import { FFmpegService } from '../services/ffmpeg.service';
import { getRandomColor, getUserNameByEmail } from '../utils/helper';
import { Ncc8, Uploadfile, User } from '../models';
import { Repository } from 'typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import {
  EmbedProps,
  EMessageMode,
  EUserType,
  FFmpegImagePath,
  FileType,
} from '../constants/configs';
import { join } from 'path';
import { MezonClientService } from 'src/mezon/services/client.service';
import { MezonClient } from 'mezon-sdk';
import { ClientConfigService } from '../config/client-config.service';
import { Cron } from '@nestjs/schedule';
import { AxiosClientService } from '../services/axiosClient.services';
import { ReplyMezonMessage } from '../asterisk-commands/dto/replyMessage.dto';
import { MessageQueue } from '../services/messageQueue.service';
import { TimeSheetService } from '../services/timesheet.services';
import { NCC8Service } from '../services/ncc8.services';
import { MediaPreparer } from '../services/sfu/media-preparer';
import { Ncc8ScheduleConfigService } from '../services/ncc8ScheduleConfig.service';
import { nccProfileMatchesListSql } from '../utils/user-clan-profile';

@Injectable()
export class Ncc8SchedulerService {
  private client: MezonClient;
  constructor(
    private ffmpegService: FFmpegService,
    @InjectRepository(Uploadfile)
    private uploadFileData: Repository<Uploadfile>,
    @InjectRepository(Ncc8)
    private ncc8Data: Repository<Ncc8>,
    private clientService: MezonClientService,
    private clientConfigService: ClientConfigService,
    private axiosClientService: AxiosClientService,
    private messageQueue: MessageQueue,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    private timeSheetService: TimeSheetService,
    private ncc8Service: NCC8Service,
    private ncc8ScheduleConfigService: Ncc8ScheduleConfigService,
  ) {
    this.client = this.clientService.getClient();
  }

  async findCurrentNcc8Episode(fileType: FileType) {
    return await this.uploadFileData
      .createQueryBuilder('upload_file')
      .where('upload_file.file_type = :fileType', { fileType })
      .orderBy('upload_file.episode', 'DESC')
      .getOne();
  }

  @Cron('0 8 * * *', { timeZone: 'Asia/Ho_Chi_Minh' })
  ncc8ClearCacheScheduler() {
    try {
      MediaPreparer.clearCache();
    } catch (error) {
      console.error('[Ncc8Scheduler] Error clearing NCC8 media cache:', error);
    }
  }

  @Cron('29 11 * * *', { timeZone: 'Asia/Ho_Chi_Minh' })
  async ncc8JoinScheduler() {
    const vietnamDate = new Date(Date.now() + 7 * 60 * 60 * 1000);
    if (
      !this.ncc8ScheduleConfigService.isEnabledWeekday(vietnamDate.getUTCDay())
    ) {
      return;
    }

    const wfhResult = await this.timeSheetService.findWFHUser();
    const wfhUserEmail = wfhResult
      .filter((item) => ['Morning', 'Fullday'].includes(item.dateTypeName))
      .map((item) => {
        return getUserNameByEmail(item.emailAddress);
      });

    const findUserWfh = await this.userRepository
      .createQueryBuilder('user')
      .leftJoin(
        'komu_user_clan_profile',
        'ncc_profile',
        'ncc_profile."userId" = "user"."userId" AND ncc_profile.clan_id = :nccClanId',
      )
      .where(nccProfileMatchesListSql('wfhUserEmail'))
      .andWhere('"user".user_type = :userType')
      .setParameters({
        nccClanId: process.env.KOMUBOTREST_CLAN_NCC_ID,
        wfhUserEmail,
        userType: EUserType.MEZON,
      })
      .getMany();
    const text = '[WARNING] Ncc8 will play in 1 minute, please go to ';
    const channelLabel = '#ncc8-radio';
    const textConfirm =
      "\nMake sure you've got message `Joining NCC8 successfully` when NCC8 start!";
    findUserWfh.map((user) => {
      const messageToUser: ReplyMezonMessage = {
        userId: user.userId,
        textContent: text + channelLabel + textConfirm,
        messOptions: {
          hg: [
            {
              channelId: process.env.MEZON_NCC8_CHANNEL_ID,
              clanId: process.env.KOMUBOTREST_CLAN_NCC_ID,
              channelLabel: 'ncc8-radio',
              channelType: 6,
              s: text.length,
              e: text.length + channelLabel.length,
            },
          ],
        },
        code: user.buzzNcc8 ? 8 : undefined,
      };
      this.messageQueue.addMessage(messageToUser);
    });
  }

  private findActiveNcc8(): Promise<Ncc8 | null> {
    return this.ncc8Data.findOne({
      where: { isActive: true },
      order: { ncc8Id: 'DESC', id: 'DESC' },
    });
  }

  @Cron('45 10 * * *', { timeZone: 'Asia/Ho_Chi_Minh' })
  async ncc8PrepareScheduler() {
    const vietnamDate = new Date(Date.now() + 7 * 60 * 60 * 1000);
    if (
      !this.ncc8ScheduleConfigService.isPlaybackWeekday(
        vietnamDate.getUTCDay(),
      )
    ) {
      return;
    }

    try {
      const countdownPath = this.ncc8Service.getCountdownFilePath();
      if (countdownPath) {
        await this.ncc8Service.encodeAndWait(countdownPath);
      }

      const latestNcc8 = await this.findActiveNcc8();
      if (latestNcc8?.url) {
        await this.ncc8Service.encodeAhead(
          latestNcc8.url,
          latestNcc8.channelId,
        );
      }
    } catch (error) {
      console.error(
        '[Ncc8Scheduler] Could not encode NCC8 ahead of time:',
        error,
      );
    }
  }

  @Cron('28 11 * * *', { timeZone: 'Asia/Ho_Chi_Minh' })
  async ncc8CountdownScheduler() {
    const vietnamDate = new Date(Date.now() + 7 * 60 * 60 * 1000);
    if (
      !this.ncc8ScheduleConfigService.isPlaybackWeekday(
        vietnamDate.getUTCDay(),
      )
    ) {
      return;
    }

    console.log(
      `[Ncc8Scheduler] ncc8CountdownScheduler triggered at ${new Date().toISOString()}`,
    );
    try {
      const latestNcc8 = await this.findActiveNcc8();

      if (!latestNcc8?.url) {
        console.warn('[Ncc8Scheduler] No active NCC8 found in database.');
        return;
      }

      console.log('[Ncc8Scheduler] Starting 2m countdown before latest NCC8:', {
        id: latestNcc8.id,
        ncc8Id: latestNcc8.ncc8Id,
        url: latestNcc8.url.split('?')[0],
      });

      const result = await this.ncc8Service.playNcc8WithCountdown(
        latestNcc8.url,
        latestNcc8.channelId,
        { alignTo1130Strict: true },
      );
      console.log(
        '[Ncc8Scheduler] Scheduled countdown initiated:',
        result,
      );
    } catch (error) {
      console.error(
        '[Ncc8Scheduler] Error during scheduled NCC8 countdown:',
        error,
      );
    }
  }

  @Cron('30 11 * * *', { timeZone: 'Asia/Ho_Chi_Minh' })
  async ncc8Scheduler() {
    const vietnamDate = new Date(Date.now() + 7 * 60 * 60 * 1000);
    if (
      !this.ncc8ScheduleConfigService.isPlaybackWeekday(
        vietnamDate.getUTCDay(),
      )
    ) {
      return;
    }

    console.log(`[Ncc8Scheduler] ncc8Scheduler triggered at ${new Date().toISOString()}`);
    try {
      const latestNcc8 = await this.findActiveNcc8();

      if (!latestNcc8?.url) {
        console.warn('[Ncc8Scheduler] No active NCC8 found in database.');
        return;
      }

      console.log('[Ncc8Scheduler] Playing latest active NCC8:', {
        id: latestNcc8.id,
        ncc8Id: latestNcc8.ncc8Id,
        url: latestNcc8.url.split('?')[0],
      });

      const result = await this.ncc8Service.playNcc8(
        latestNcc8.url,
        latestNcc8.channelId,
        { skipIfAlreadyPlaying: true },
      );
      console.log(
        '[Ncc8Scheduler] Scheduled playNcc8 initiated successfully:',
        result,
      );
    } catch (error) {
      console.error('[Ncc8Scheduler] Error during scheduled NCC8 playback:', error);
    }
  }

  // @Cron('5 12 * * 5', { timeZone: 'Asia/Ho_Chi_Minh' })
  async ncc8SummaryScheduler() {
    const currentNcc8 = await this.findCurrentNcc8Episode(FileType.NCC8);
    const currentNcc8FileName = currentNcc8?.fileName;
    console.log('currentNcc8FileName', currentNcc8FileName);
    const { data } = await this.axiosClientService.post(
      process.env.NCC8_SUMARY_API,
      {
        file_name: currentNcc8FileName,
      },
    );
    const embed: EmbedProps[] = [
      {
        color: getRandomColor(),
        title: `NCC8 SUMARY SỐ ${currentNcc8?.episode ?? 'GÌ GÌ ĐÓ'}`,
        description: '```' + `${data?.response}` + '```',
        timestamp: new Date().toISOString(),
        footer: {
          text: 'Powered by Mezon',
          icon_url:
            'https://play-lh.googleusercontent.com/bsmWP6NITo2u0FFQC8nD_K-pEX3tKPjItUAK85ccOI4Bq2qdhxdKBPHtbSJqrQDgrr0Bc-SXipyqpUsIposl=w480-h960-rw',
        },
      },
    ];
    const replyMessage: ReplyMezonMessage = {
      clan_id: this.clientConfigService.clandNccId,
      channel_id: this.clientConfigService.mezonNhaCuaChungChannelId,
      is_public: false,
      mode: EMessageMode.CHANNEL_MESSAGE,
      msg: {
        t: '',
        embed,
      },
    };
    this.messageQueue.addMessage(replyMessage);
  }
}
