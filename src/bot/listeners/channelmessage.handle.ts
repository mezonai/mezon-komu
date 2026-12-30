import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  Events,
  ChannelMessage,
  MezonClient,
  EMarkdownType,
} from 'mezon-sdk';
import { MezonClientService } from 'src/mezon/services/client.service';
import { ReplyMezonMessage } from '../asterisk-commands/dto/replyMessage.dto';
import { Asterisk } from '../asterisk-commands/asterisk';
import { IsNull, Repository } from 'typeorm';
import { checkTimeMention } from '../utils/helper';
import {
  Channel,
  ChannelMezon,
  Mentioned,
  MezonClan,
  Msg,
  Quiz,
  User,
  UserQuiz,
} from '../models';
import { InjectRepository } from '@nestjs/typeorm';
import { BOT_ID, EMessageMode, EUserType } from '../constants/configs';
import { AxiosClientService } from '../services/axiosClient.services';
import {
  refGenerate,
  replyMessageGenerate,
} from '../utils/generateReplyMessage';
import { ClientConfigService } from '../config/client-config.service';
import { checkAnswerFormat } from '../utils/helper';
import { QuizService } from '../services/quiz.services';
import { MessageQueue } from '../services/messageQueue.service';
import { UtilsService } from '../services/utils.services';
import { invalidCharacter } from '../constants/text';
import { PollTrackerService } from '../services/PollTracker.services';
import { VoiceRoomAllocatorService } from '../services/voiceRoomAllocator.services';
import { AIUserAccessCacheService } from '../services/aiUserAccessCache.service';

const COMMAND_PERMISSION_BYPASS_USER_IDS = [
  '1827994776956309504',
  '1779815181480628224',
];

const MEKNOW_URL =
  process.env.MEKNOW_URL ??
  'https://meknow.mezon.vn/forward/mezon/v1/messages';
const NCC8_UPLOAD_CACHE_TTL_MS = 5 * 60 * 1000;
const UPCOMING_MEETING_ROOM_HOLD_MS = 30 * 1000;
const UPCOMING_MESSAGE_DEDUPE_TTL_MS = 60 * 1000;

@Injectable()
export class EventListenerChannelMessage {
  private readonly logger = new Logger(EventListenerChannelMessage.name);
  private client: MezonClient;
  private readonly pendingNcc8Uploads = new Map<
    string,
    { message: ChannelMessage; cleanupTimer: NodeJS.Timeout }
  >();
  private readonly processedUpcomingMessages = new Map<string, number>();

  constructor(
    private clientService: MezonClientService,
    private asteriskCommand: Asterisk,
    @InjectRepository(Mentioned)
    private mentionedRepository: Repository<Mentioned>,
    @InjectRepository(ChannelMezon)
    private channelRepository: Repository<ChannelMezon>,
    @InjectRepository(User) private userRepository: Repository<User>,
    @InjectRepository(MezonClan)
    private mezonClanRepository: Repository<MezonClan>,
    @InjectRepository(UserQuiz)
    private userQuizRepository: Repository<UserQuiz>,
    @InjectRepository(Quiz)
    private quizRepository: Repository<Quiz>,
    private readonly axiosClientService: AxiosClientService,
    private clientConfigService: ClientConfigService,
    private quizService: QuizService,
    private messageQueue: MessageQueue,
    private utilsService: UtilsService,
    private pollTrackerService: PollTrackerService,
    private voiceRoomAllocator: VoiceRoomAllocatorService,
    private aiUserAccessCacheService: AIUserAccessCacheService,
  ) {
    this.client = this.clientService.getClient();
  }

  async isWebhookUser(message: ChannelMessage) {
    const webhook = await this.userRepository.find({
      where: [
        { roles: IsNull(), user_type: EUserType.MEZON },
        { deactive: true, user_type: EUserType.MEZON },
      ],
    });
    const webhookId = webhook.map((item) => item.userId);
    return webhookId.includes(message.sender_id);
  }

  findUniqueElements(arr1, arr2) {
    const uniqueInArr1 = arr1.filter((item) => !arr2.includes(item)) || [];
    const uniqueInArr2 = arr2.filter((item) => !arr1.includes(item)) || [];
    return { uniqueInArr1, uniqueInArr2 };
  }

  @OnEvent(Events.ChannelMessage)
  async handleMentioned(message: ChannelMessage) {
    try {
      if (message.clan_id !== process.env.KOMUBOTREST_CLAN_NCC_ID) return;
      if (!invalidCharacter.includes(message?.content?.t)) {
        await Promise.all([
          this.userRepository
            .createQueryBuilder()
            .update(User)
            .set({ last_message_id: message.message_id })
            .where('"userId" = :userId', { userId: message.sender_id })
            .execute(),
          this.mentionedRepository
            .createQueryBuilder()
            .update(Mentioned)
            .set({ confirm: true, reactionTimestamp: Date.now() })
            .where(`"channelId" = :channelId`, {
              channelId: message.channel_id,
            })
            .andWhere(`"mentionUserId" = :mentionUserId`, {
              mentionUserId: message.sender_id,
            })
            .andWhere(`"confirm" = :confirm`, { confirm: false })
            .execute(),
        ]);
      }

      const client = await this.userRepository
        .createQueryBuilder('user')
        .where('(:role = ANY(user.roles) AND user.user_type = :userType)', {
          role: '1832750986804858880',
          userType: EUserType.MEZON,
        })
        .orWhere('user.deactive IS TRUE')
        .orWhere('user.bot IS TRUE')
        .getMany();
      const clientId = client.map((item) => item.userId);
      const findChannel = await this.channelRepository.findOne({
        where: { channel_id: message.channel_id },
      });

      if (
        message.sender_id === this.clientConfigService.botKomuId ||
        message.sender_id === '0' ||
        !findChannel
      )
        return;

      if (
        (await this.isWebhookUser(message)) ||
        (await this.utilsService.checkHoliday())
      )
        return;

      if (
        (!message.content ||
          typeof message.content.t !== 'string' ||
          message.mode === 4 ||
          message.content.t?.split(' ')?.includes('@here')) &&
        message.code !== 2 &&
        !message.hide_editted &&
        message.mode === 2
      )
        return;

      const checkCategoriesId: string[] = [
        '1779484504386179072', // PROJECTS
        '1833102872493953024', // PRODUCTS
        '1832960022313701376', // LOREN
        '1833343309028790272', // HRM&IT
        '1780077650828595200', // MANAGEMENT
        '1833336406043267072', // PRJ-EU
        '1833335148804837376', // prj-jp
        '1833335520520835072', // prj-uk
        '1833335458617102336', // prj-apac
      ];

      if (!checkTimeMention(new Date())) return;
      if (Array.isArray(message.mentions) && message.mentions.length) {
        let validCategory: boolean = checkCategoriesId.includes(
          findChannel?.category_id,
        );
        if (!findChannel.category_id) {
          const findChannelParent = await this.channelRepository.findOne({
            where: { channel_id: findChannel.parent_id },
          });
          validCategory = checkCategoriesId.includes(
            findChannelParent?.category_id,
          );
        }

        if (!validCategory) return;

        message.mentions.forEach(async (user) => {
          if (
            user?.user_id === this.clientConfigService.botKomuId ||
            clientId.includes(user?.user_id) ||
            user?.role_id !== '0' ||
            message.code ||
            !message.hide_editted
          )
            return;
          const data = {
            messageId: message.message_id,
            authorId: message.sender_id,
            channelId: message.channel_id,
            mentionUserId: user.user_id,
            createdTimestamp: new Date(
              message.create_time ?? Date.now(),
            ).getTime(),
            noti: false,
            confirm: false,
            punish: false,
            reactionTimestamp: null,
          };
          await this.mentionedRepository.insert(data);
        });
      }

      if (message.code || !message.hide_editted) {
        const listMentionByMessageId = await this.mentionedRepository.find({
          where: {
            messageId: message.message_id,
            channelId: message.channel_id,
            confirm: false,
            reactionTimestamp: null,
          },
        });
        const listMentionConfirmedByMessageId =
          await this.mentionedRepository.find({
            where: {
              messageId: message.message_id,
              channelId: message.channel_id,
              confirm: true,
              reactionTimestamp: null,
            },
          });
        const currentMentionUserIds = listMentionByMessageId.map(
          (user) => user.mentionUserId,
        );
        const currentMentionConfirmedUserIds =
          listMentionConfirmedByMessageId.map((user) => user.mentionUserId);
        const messageMentionUserIds = message.mentions.map(
          (user) => user.user_id,
        );
        if (
          message.code === 1 ||
          (!message.hide_editted && message.mode === 2)
        ) {
          const { uniqueInArr1: usersRemoved, uniqueInArr2: usersAdded } =
            this.findUniqueElements(
              currentMentionUserIds,
              messageMentionUserIds,
            );

          usersRemoved.forEach(async (id) => {
            await this.mentionedRepository.update(
              {
                channelId: message.channel_id,
                messageId: message.message_id,
                mentionUserId: id,
              },
              {
                confirm: true,
                reactionTimestamp: new Date(message.create_time).getTime(),
              },
            );
          });

          // usersAdded.forEach(async (id) => {
          //   if (currentMentionConfirmedUserIds.includes(id)) return;
          //   const findMention = await this.mentionedRepository.find({
          //     where: {
          //       messageId: message.message_id,
          //       mentionUserId: id,
          //       channelId: message.channel_id,
          //     },
          //   });
          //   if (findMention.length) {
          //     const userIdsMention = findMention.map(
          //       (user) => user.mentionUserId,
          //     );
          //     userIdsMention.forEach(async (id) => {
          //       await this.mentionedRepository.update(
          //         {
          //           channelId: message.channel_id,
          //           messageId: message.message_id,
          //           mentionUserId: id,
          //         },
          //         {
          //           confirm: false,
          //           reactionTimestamp: null,
          //         },
          //       );
          //     });
          //     return;
          //   }
          //   const data = {
          //     messageId: message.message_id,
          //     authorId: message.sender_id,
          //     channelId: message.channel_id,
          //     mentionUserId: id,
          //     createdTimestamp: new Date(message.create_time).getTime(),
          //     noti: false,
          //     confirm: false,
          //     punish: false,
          //     reactionTimestamp: null,
          //   };
          //   await this.mentionedRepository.insert(data);
          // });
          return;
        }

        if (
          message.code === 2 ||
          (!message.hide_editted && message.mode === 0)
        ) {
          currentMentionUserIds.forEach(async (id) => {
            await this.mentionedRepository.update(
              {
                channelId: message.channel_id,
                messageId: message.message_id,
                mentionUserId: id,
              },
              {
                confirm: true,
                reactionTimestamp: new Date(message.create_time).getTime(),
              },
            );
          });
          return;
        }
      }
    } catch (error) {
      console.log(error);
    }
  }

  private prepareNcc8UploadMessage(msg: ChannelMessage): {
    message: ChannelMessage;
    shouldExecute: boolean;
    bypassEditGuard: boolean;
  } {
    const messageContent = msg.content as
      | (typeof msg.content & { presign_finish?: unknown })
      | undefined;
    const presignFinish = messageContent?.presign_finish;
    const isNcc8AddMessage =
      typeof msg.content?.t === 'string' &&
      /^\s*(?:\*ncc8\s+add|\*register)(?:\s|$)/i.test(msg.content.t);

    if (!isNcc8AddMessage) {
      return {
        message: msg,
        shouldExecute: true,
        bypassEditGuard: false,
      };
    }

    const uploadCacheKey = `${msg.clan_id}:${msg.channel_id}:${msg.message_id}`;

    if (
      msg.code === 0 &&
      isNcc8AddMessage &&
      Array.isArray(presignFinish) &&
      presignFinish.length === 0 &&
      msg.attachments?.length
    ) {
      const existingUpload = this.pendingNcc8Uploads.get(uploadCacheKey);
      if (existingUpload) clearTimeout(existingUpload.cleanupTimer);

      const cleanupTimer = setTimeout(() => {
        const pendingUpload = this.pendingNcc8Uploads.get(uploadCacheKey);
        if (pendingUpload?.message === msg) {
          this.pendingNcc8Uploads.delete(uploadCacheKey);
        }
      }, NCC8_UPLOAD_CACHE_TTL_MS);
      cleanupTimer.unref();

      this.pendingNcc8Uploads.set(uploadCacheKey, {
        message: msg,
        cleanupTimer,
      });
      return {
        message: msg,
        shouldExecute: false,
        bypassEditGuard: false,
      };
    }

    const isNcc8PresignFinishMessage =
      msg.code === 1 &&
      isNcc8AddMessage &&
      Array.isArray(presignFinish) &&
      presignFinish.length > 0;

    if (isNcc8PresignFinishMessage) {
      const pendingUpload = this.pendingNcc8Uploads.get(uploadCacheKey);
      if (!pendingUpload || pendingUpload.message.sender_id !== msg.sender_id) {
        return {
          message: msg,
          shouldExecute: false,
          bypassEditGuard: false,
        };
      }

      clearTimeout(pendingUpload.cleanupTimer);
      this.pendingNcc8Uploads.delete(uploadCacheKey);
      return {
        message: {
          ...pendingUpload.message,
          ...msg,
          content: {
            ...pendingUpload.message.content,
            ...msg.content,
          },
          attachments: pendingUpload.message.attachments,
        },
        shouldExecute: true,
        bypassEditGuard: true,
      };
    }

    return {
      message: msg,
      shouldExecute: true,
      bypassEditGuard: false,
    };
  }

  @OnEvent(Events.ChannelMessage)
  async handleCommand(msg: ChannelMessage) {
    if (!msg.clan_id) return;

    const ncc8UploadMessage = this.prepareNcc8UploadMessage(msg);
    if (!ncc8UploadMessage.shouldExecute) return;

    msg = ncc8UploadMessage.message;
    if (
      !ncc8UploadMessage.bypassEditGuard &&
      (msg.code || !msg.hide_editted)
    )
      return; // Do not support case edit message, except NCC8 presign completion
    try {
      const content = msg.content.t;
      let replyMessage: ReplyMezonMessage;
      if (typeof content == 'string' && content.trim()) {
        const firstLetter = content.trim()[0];
        switch (firstLetter) {
          case '*':
            const commandName = content
              .trim()
              .slice(1)
              .split(/\s+/)[0]
              .toLowerCase();
            const canBypassCommandPermission =
              ['toggleactive', 'blockcommand'].includes(commandName) &&
              COMMAND_PERMISSION_BYPASS_USER_IDS.includes(msg.sender_id);
            const clan = await this.mezonClanRepository.findOne({
              where: {
                clan_id: msg.clan_id,
              },
            });
            const canUseCommand =
              clan?.can_use_command ||
              (!clan && msg.clan_id === this.clientConfigService.clandNccId);
            if (!canBypassCommandPermission && !canUseCommand) {
              const channel = await this.client.channels.fetch(msg.channel_id);
              const message = await channel.messages.fetch(msg.message_id);
              const text = 'Commands are disabled in this clan!';
              await message.reply({
                t: text,
                mk: [{ type: EMarkdownType.PRE, s: 0, e: text.length }],
              });
              break;
            }
            const blockedCommands = (clan?.blocked_commands ?? []).map(
              (command) => command.toLowerCase(),
            );
            if (
              !canBypassCommandPermission &&
              blockedCommands.includes(commandName)
            ) {
              const channel = await this.client.channels.fetch(msg.channel_id);
              const message = await channel.messages.fetch(msg.message_id);
              const text = `Command *${commandName} is disabled in this clan!`;
              await message.reply({
                t: text,
                mk: [{ type: EMarkdownType.PRE, s: 0, e: text.length }],
              });
              break;
            }
            replyMessage = await this.asteriskCommand.execute(content, msg);
            break;
          default:
            return;
          // console.log(msg);
        }

        if (replyMessage) {
          const replyMessageArray = Array.isArray(replyMessage)
            ? replyMessage
            : [replyMessage];
          for (const mess of replyMessageArray) {
            this.messageQueue.addMessage({
              ...mess,
              sender_id: msg.sender_id,
              message_id: msg.message_id,
            });
          }
        }
      }
    } catch (e) {
      console.log(e);
    }
  }

  private async shouldIgnoreAIUser(userId: string) {
    const cachedRestrictionStatus =
      this.aiUserAccessCacheService.getRestrictionStatus(userId);
    if (cachedRestrictionStatus !== undefined) {
      return cachedRestrictionStatus;
    }

    const user = await this.userRepository.findOne({
      select: {
        userId: true,
        bot: true,
        deactive: true,
      },
      where: { userId },
    });

    const isRestricted = Boolean(user?.bot || user?.deactive);
    this.aiUserAccessCacheService.setRestrictionStatus(userId, isRestricted);

    return isRestricted;
  }

  @OnEvent(Events.ChannelMessage)
  async handleAIforbot(msg: ChannelMessage) {
    if (
      msg.channel_id === this.clientConfigService.machleoChannelId ||
      msg.code ||
      msg.sender_id === BOT_ID
    )
      return;
    try {
      const mentions = Array.isArray(msg.mentions) ? msg.mentions : [];
      const refs = Array.isArray(msg.references) ? msg.references : [];
      const text = msg?.content?.t?.trim();
      const isMentionBot = mentions.some((obj) => obj.user_id === BOT_ID);
      const isReplyBot = refs.some(
        (obj) => obj.message_sender_id === BOT_ID,
      );
      if (
        !text ||
        text.startsWith('*') ||
        (!isMentionBot && !isReplyBot)
      ) {
        return;
      }
      if (await this.shouldIgnoreAIUser(msg.sender_id)) return;

      const textWithoutMentions = [...mentions]
        .sort((a, b) => b.s - a.s)
        .reduce(
          (content, mention) =>
            content.slice(0, mention.s) + content.slice(mention.e),
          text,
        )
        .trim();
      if (!textWithoutMentions) {
        return;
      }

      const contentWithoutSpaces = textWithoutMentions.replace(/\s/g, '');
      if (
        [...contentWithoutSpaces].every((char) =>
          invalidCharacter.includes(char),
        )
      ) {
        return;
      }

      let replyContent: Record<string, unknown>;

      let komyReply: any;
      try {
        try {
          const currentChannel = await this.client.channels.fetch(msg.channel_id);
          const userMessage = await currentChannel.messages.fetch(msg.message_id);
          komyReply = await userMessage.reply({ t: 'Chờ xíu nha, mình đang suy nghĩ câu trả lời...' })
        } catch (e) {
          const messageContent =
            'Không thể lấy thông tin chính sách. Vui lòng thử lại sau.';
          replyContent = {
            messageContent,
            mk: [{ type: 'pre', s: 0, e: messageContent.length }],
            mentions: [],
          };
          const replyMessage = replyMessageGenerate(replyContent, msg);
          this.messageQueue.addMessage(replyMessage);
          return;
        }

        const payload = {
          ...msg,
          content: {
            ...msg.content,
            t: text.replace('@KOMU', 'bạn'),
          },
        };

        const { data } = await this.axiosClientService.post(
          MEKNOW_URL,
          payload,
          {
            headers: {
              Authorization: `Bearer ${process.env.MEKNOW_TOKEN}`,
            },
            responseType: 'text',
          },
        );
        console.log('data: ', data);
        const frames = (data as string).trim().split('\n\n');
        const { mezon } = JSON.parse(
          frames[frames.length - 1].split('\ndata: ')[1],
        );

        if (!mezon) {
          throw new Error('No mezon response');
        }

        replyContent = {
          messageContent: mezon.t ?? '',
          mentions: [],
        };
        for (const key of ['mk', 'hg', 'embed', 'components', 'lk', 'ej', 'vk']) {
          if (mezon[key]) replyContent[key] = mezon[key];
        }
      } catch (e) {
        const messageContent =
          'Không thể lấy thông tin chính sách. Vui lòng thử lại sau.';
        replyContent = {
          messageContent,
          mk: [{ type: 'pre', s: 0, e: messageContent.length }],
          mentions: [],
        };
      }
      const replyMessage = replyMessageGenerate(replyContent, msg);
      this.messageQueue.addMessage(replyMessage);
      await komyReply.delete();
    } catch (e) {
      console.log(e);
    }
  }

  @OnEvent(Events.ChannelMessage)
  async handleAnswerBotQuiz(msg: ChannelMessage) {
    if (msg.code) return;
    try {
      if (msg.mode == EMessageMode.DM_MESSAGE && msg.sender_id !== BOT_ID) {
        await this.userRepository.update(
          { userId: msg.sender_id },
          {
            botPing: false,
          },
        );
        const query = this.userQuizRepository
          .createQueryBuilder()
          .where('"channel_id" = :channel_id', {
            channel_id: msg.channel_id,
          })
          .select('*');
        if (
          msg.references &&
          Array.isArray(msg.references) &&
          msg.references.length > 0
        ) {
          query.andWhere('"message_id" = :mess_id', {
            mess_id: msg.references[0].message_ref_id,
          });
          const userQuiz = await query.getRawOne();
          if (userQuiz && userQuiz?.['userId']) {
            let mess = '';
            const messOptions = {};
            if (userQuiz['answer']) {
              mess = `Bạn đã trả lời câu hỏi này rồi`;
            } else {
              const question = await this.quizRepository
                .createQueryBuilder()
                .where('id = :quizId', { quizId: userQuiz['quizId'] })
                .select('*')
                .getRawOne();
              if (question) {
                const answer = msg.content.t;
                if (!checkAnswerFormat(answer, question['options'].length)) {
                  mess = `Bạn vui lòng trả lời đúng số thứ tự các đáp án câu hỏi`;
                } else {
                  const correctAnser =
                    Number(answer) === Number(question['correct']);
                  if (correctAnser) {
                    const newUser = await this.quizService.addScores(
                      userQuiz['userId'],
                    );
                    if (!newUser) return;
                    mess = `Correct!!!, you have ${newUser[0].scores_quiz} points`;
                    await this.quizService.saveQuestionCorrect(
                      userQuiz['userId'],
                      userQuiz['quizId'],
                      Number(answer),
                    );
                  } else {
                    mess = `Incorrect!!!, The correct answer is ${question['correct']}`;
                    await this.quizService.saveQuestionInCorrect(
                      userQuiz['userId'],
                      userQuiz['quizId'],
                      Number(answer),
                    );
                  }
                  const link = `https://quiz.nccsoft.vn/question/update/${userQuiz['quizId']}`;
                  messOptions['embed'] = [
                    {
                      color: `${correctAnser ? '#1E9F2E' : '#ff0101'}`,
                      title: `${mess}`,
                    },
                    {
                      color: `${'#ff0101'}`,
                      title: `Complain`,
                      url: link,
                    },
                  ];
                }
              }
            }
            const messageToUser: ReplyMezonMessage = {
              userId: msg.sender_id,
              textContent: userQuiz['answer'] ? mess : 'Bạn vui lòng trả lời đúng số thứ tự các đáp án câu hỏi',
              messOptions: messOptions,
              attachments: [],
              refs: refGenerate(msg),
            };
            this.messageQueue.addMessage(messageToUser);
          }
        }
        await this.userRepository.update(
          { userId: msg.sender_id },
          {
            botPing: false,
          },
        );
      }
    } catch (error) {
      console.log('answer bot error', error, msg);
    }
  }

  @OnEvent(Events.ChannelMessage)
  async handleMessageCreated(data: ChannelMessage) {
    const clanId = data?.clan_id;
    const channelId = data?.channel_id;
    const messageId = data?.message_id;
    if (!clanId || !channelId || !messageId) return;
    this.pollTrackerService.handleNewMessage(
      clanId,
      channelId,
      messageId,
      data,
    );
  }

  async getListVoiceChannelAvalable() {
    return this.voiceRoomAllocator.getAvailableVoiceChannels(
      process.env.KOMUBOTREST_CLAN_NCC_ID,
    );
  }

  private isDuplicateUpcomingMessage(messageId?: string) {
    if (!messageId) return false;
    const now = Date.now();
    this.processedUpcomingMessages.forEach((expiresAt, id) => {
      if (expiresAt <= now) {
        this.processedUpcomingMessages.delete(id);
      }
    });
    if (this.processedUpcomingMessages.has(messageId)) {
      return true;
    }
    this.processedUpcomingMessages.set(
      messageId,
      now + UPCOMING_MESSAGE_DEDUPE_TTL_MS,
    );
    return false;
  }

  @OnEvent(Events.ChannelMessage)
  async handleUpComingMessage(message: ChannelMessage) {
    if (message.code !== 13 || !message.content?.t?.includes('has started'))
      return;
    if (this.isDuplicateUpcomingMessage(message.message_id)) return;
    if (await this.utilsService.checkHoliday()) return;

    const clanId = process.env.KOMUBOTREST_CLAN_NCC_ID;
    const preferredChannelIds = Array.isArray(message.content?.hg)
      ? message.content.hg
          .map(
            (item: any) =>
              item?.channelId || item?.channelid || item?.channel_id,
          )
          .filter(Boolean)
      : [];

    const { selectedChannel, requestedChannel, isRoomChanged, queueIndex } =
      await this.voiceRoomAllocator.allocateRoomForEvent(
        clanId,
        preferredChannelIds,
        UPCOMING_MEETING_ROOM_HOLD_MS,
      );
    if (!selectedChannel) return;

    this.logger.log(
      `Upcoming meeting room allocated: index=#${queueIndex} changed=${isRoomChanged} requested=${requestedChannel?.channel_id ?? 'none'} selected=${selectedChannel.channel_id} channel=${message.channel_id}`,
    );

    const selectedLabel = selectedChannel.channel_label || '';
    let replyText = '';
    const hg: any[] = [];

    if (isRoomChanged && requestedChannel?.channel_label) {
      const prefix = `@here Room ${requestedChannel.channel_label} is currently in use, so our meeting room has been changed to `;
      replyText = `${prefix}#${selectedLabel}`;
      hg.push({
        channelId: selectedChannel.channel_id,
        clanId: selectedChannel.clan_id || clanId,
        channelLabel: selectedLabel,
        channelType: selectedChannel.channel_type ?? 10,
        s: prefix.length,
        e: prefix.length + 1 + selectedLabel.length,
      });
    } else if (isRoomChanged) {
      const prefix = `@here The scheduled room is currently in use, so our meeting room has been changed to `;
      replyText = `${prefix}#${selectedLabel}`;
      hg.push({
        channelId: selectedChannel.channel_id,
        clanId: selectedChannel.clan_id || clanId,
        channelLabel: selectedLabel,
        channelType: selectedChannel.channel_type ?? 10,
        s: prefix.length,
        e: prefix.length + 1 + selectedLabel.length,
      });
    } else {
      const prefix = `@here Our meeting room is `;
      replyText = `${prefix}#${selectedLabel}`;
      hg.push({
        channelId: selectedChannel.channel_id,
        clanId: selectedChannel.clan_id || clanId,
        channelLabel: selectedLabel,
        channelType: selectedChannel.channel_type ?? 10,
        s: prefix.length,
        e: prefix.length + 1 + selectedLabel.length,
      });
    }

    try {
      const channel = await this.client.channels.fetch(message.channel_id);
      const message2 = await channel.messages.fetch(message.message_id);
      await message2.reply(
        {
          t: replyText,
          hg,
        },
        [{ user_id: process.env.MEZON_HERE_USER_ID, s: 0, e: 5 }],
      );
    } catch (error) {
      this.voiceRoomAllocator.releaseRoomReservation(
        clanId,
        selectedChannel.channel_id,
      );
      this.logger.warn(
        `Failed to reply upcoming meeting room for message=${message.message_id}: ${String(error)}`,
      );
    }
  }
}
