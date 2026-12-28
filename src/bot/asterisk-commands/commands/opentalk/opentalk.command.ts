import { ChannelMessage } from 'mezon-sdk';
import { Command } from 'src/bot/base/commandRegister.decorator';
import { CommandMessage } from '../../abstracts/command.abstract';
import { InjectRepository } from '@nestjs/typeorm';
import { EventMezon, User } from 'src/bot/models';
import { Repository } from 'typeorm';
import { UpdateTimeType } from 'src/bot/services/opentalk.services';
import { VoiceSessionTrackingService } from 'src/bot/services/voiceSessionTracking.services';
import { Ncc8ScheduleConfigService } from 'src/bot/services/ncc8ScheduleConfig.service';

@Command('opt')
export class OpentalkCommand extends CommandMessage {
  constructor(
    private voiceSessionTrackingService: VoiceSessionTrackingService,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    @InjectRepository(EventMezon)
    private readonly eventRepo: Repository<EventMezon>,
    private ncc8ScheduleConfigService: Ncc8ScheduleConfigService,
  ) {
    super();
  }

  isValidDateFormat(input: string): boolean {
    const regex = /^\d{2}\/\d{2}\/\d{4}$/;
    return regex.test(input);
  }

  chunkArray<T>(array: T[], chunkSize: number) {
    const result: T[][] = [];
    for (let i = 0; i < array.length; i += chunkSize) {
      result.push(array.slice(i, i + chunkSize));
    }
    return result;
  }

  async execute(args: string[], message: ChannelMessage) {
    const allowedIds = ['1827994776956309504', '1779815181480628224'];

    if (!allowedIds.includes(message.sender_id)) return;

    if (args[0] === 'ncc8day') {
      const action = args[1];
      const weekday = this.ncc8ScheduleConfigService.parseWeekday(args[2]);

      if (action === 'list') {
        const enabledDays = this.ncc8ScheduleConfigService
          .getEnabledWeekdays()
          .map((day) => this.ncc8ScheduleConfigService.formatWeekday(day))
          .join(', ');
        const optionalDays = this.ncc8ScheduleConfigService
          .getOptionalWeekdays()
          .map((day) => this.ncc8ScheduleConfigService.formatWeekday(day))
          .join(', ');
        const playbackDays = this.ncc8ScheduleConfigService
          .getPlaybackWeekdays()
          .map((day) => this.ncc8ScheduleConfigService.formatWeekday(day))
          .join(', ');
        const text =
          `NCC8 enabled days: ${enabledDays || 'none'}\n` +
          `Optional days: ${optionalDays || 'none'}\n` +
          `Auto-play days: ${playbackDays || 'none'}`;
        return this.replyMessageGenerate(
          { messageContent: text, mk: [{ type: 'pre', s: 0, e: text.length }] },
          message,
        );
      }

      if (!['enable', 'disable'].includes(action) || weekday === null) {
        const text =
          'Command: *opt ncc8day list | enable <thu2..cn|mon..sun> | disable <thu2..cn|mon..sun>';
        return this.replyMessageGenerate(
          { messageContent: text, mk: [{ type: 'pre', s: 0, e: text.length }] },
          message,
        );
      }

      const enabledDays =
        action === 'enable'
          ? this.ncc8ScheduleConfigService.enableWeekday(weekday)
          : this.ncc8ScheduleConfigService.disableWeekday(weekday);
      const enabledText = enabledDays
        .map((day) => this.ncc8ScheduleConfigService.formatWeekday(day))
        .join(', ');
      const playbackText = this.ncc8ScheduleConfigService
        .getPlaybackWeekdays()
        .map((day) => this.ncc8ScheduleConfigService.formatWeekday(day))
        .join(', ');
      const text =
        `NCC8 ${action} ${this.ncc8ScheduleConfigService.formatWeekday(weekday)} success.\n` +
        `Enabled days: ${enabledText || 'none'}\n` +
        `Auto-play days: ${playbackText || 'none'}`;
      return this.replyMessageGenerate(
        { messageContent: text, mk: [{ type: 'pre', s: 0, e: text.length }] },
        message,
      );
    }

    if (args[0] === 'toggle') {
      const eventId = args[1];

      const event = await this.eventRepo.findOne({ where: { id: eventId } });
      if (!event) {
        const text = 'Không có events!';
        return this.replyMessageGenerate(
          { messageContent: text, mk: [{ type: 'pre', s: 0, e: text.length }] },
          message,
        );
      }

      event.active = !event.active;
      await this.eventRepo.save(event);

      const text = `Event now ${event.active ? 'active' : 'disabled'}`;
      return this.replyMessageGenerate(
        { messageContent: text, mk: [{ type: 'pre', s: 0, e: text.length }] },
        message,
      );
    }

    if (args[0] === 'list') {
      const query = this.eventRepo
        .createQueryBuilder('e')
        .where(
          'e.channelVoiceId IS NOT NULL AND e.channelVoiceId != :empty AND e.channelVoiceId != :zero',
          { empty: '', zero: '0' },
        )
        .orderBy('e.id', 'DESC')
        .limit(15);

      if (args[1]?.toLowerCase() === 'active') {
        query.andWhere('e.active = :active', { active: true });
      }

      const events = await query.getMany();

      if (!events.length) {
        const text = 'Không có events!';
        return this.replyMessageGenerate(
          {
            messageContent: text,
            mk: [{ type: 'pre', s: 0, e: text.length }],
          },
          message,
        );
      }

      const result = events
        .map((e, i) => {
          const raw = e.timeStart;
          const time = Number(raw);
          const date = new Date(time);
          return `${i + 1}. ${e.id} | ${e.title} | ${new Date(date).toLocaleString()} | ${e.channelVoiceId ?? 'không có'} | ${e.active}`;
        })
        .join('\n');

      return this.replyMessageGenerate(
        {
          messageContent: result,
          mk: [{ type: 'pre', s: 0, e: result.length }],
        },
        message,
      );
    }

    if (args[0] === 'up') {
      const userId = args[1];
      const min = +args[2];
      const dateStr = args[3];

      if (dateStr && !this.isValidDateFormat(dateStr)) {
        const text =
          'Định dạng ngày không hợp lệ! Vui lòng dùng: dd/MM/yyyy (ví dụ: 15/10/2026)';
        return this.replyMessageGenerate(
          {
            messageContent: text,
            mk: [{ type: 'pre', s: 0, e: text.length }],
          },
          message,
        );
      }

      const adjusted =
        await this.voiceSessionTrackingService.adjustUserVoiceSessionTime(
          userId,
          min,
          UpdateTimeType.UP,
          dateStr,
        );
      const displayDate = dateStr ? ` ngày ${dateStr}` : '';
      const messageContent = adjusted
        ? `Tăng ${min} phút${displayDate} success! ${userId}`
        : `Không thể tăng thời gian cho ${userId}. Kiểm tra user ID, số phút hoặc ngày.`;
      return this.replyMessageGenerate(
        {
          messageContent,
          mk: [{ type: 'pre', s: 0, e: messageContent.length }],
        },
        message,
      );
    }

    if (args[0] === 'down') {
      const userId = args[1];
      const min = +args[2];
      const dateStr = args[3];

      if (dateStr && !this.isValidDateFormat(dateStr)) {
        const text =
          'Định dạng ngày không hợp lệ! Vui lòng dùng: dd/MM/yyyy (ví dụ: 15/10/2026)';
        return this.replyMessageGenerate(
          {
            messageContent: text,
            mk: [{ type: 'pre', s: 0, e: text.length }],
          },
          message,
        );
      }

      const adjusted =
        await this.voiceSessionTrackingService.adjustUserVoiceSessionTime(
          userId,
          min,
          UpdateTimeType.DOWN,
          dateStr,
        );
      const displayDate = dateStr ? ` ngày ${dateStr}` : '';
      const messageContent = adjusted
        ? `Giảm ${min} phút${displayDate} success! ${userId}`
        : `Không thể giảm thời gian cho ${userId}. Kiểm tra user ID, số phút hoặc ngày.`;
      return this.replyMessageGenerate(
        {
          messageContent,
          mk: [{ type: 'pre', s: 0, e: messageContent.length }],
        },
        message,
      );
    }

    return;
  }
}
