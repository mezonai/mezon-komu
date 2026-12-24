import { ChannelMessage, MezonClient } from 'mezon-sdk';
import { Command } from 'src/bot/base/commandRegister.decorator';
import { CommandMessage } from '../../abstracts/command.abstract';
import { UserStatusService } from '../user-status/userStatus.service';
import { InjectRepository } from '@nestjs/typeorm';
import { User, UserClanProfile } from 'src/bot/models';
import { Repository } from 'typeorm';
import { EmbedProps, EUserType } from 'src/bot/constants/configs';
import { EUserError } from 'src/bot/constants/error';
import { MezonClientService } from 'src/mezon/services/client.service';
import { getRandomColor } from 'src/bot/utils/helper';

@Command('avatar')
export class AvatarCommand extends CommandMessage {
  private client: MezonClient;
  constructor(
    @InjectRepository(User)
    private userRepository: Repository<User>,
    @InjectRepository(UserClanProfile)
    private userClanProfileRepository: Repository<UserClanProfile>,
    private clientService: MezonClientService,
  ) {
    super();
    this.client = this.clientService.getClient();
  }

  async execute(args: string[], message: ChannelMessage) {
    let messageContent: string;
    let userQuery: string;

    if (Array.isArray(message.references) && message.references.length) {
      userQuery = message.references[0].message_sender_username;
    } else {
      if (
        Array.isArray(message.mentions) &&
        message.mentions.length &&
        args[0]?.startsWith('@')
      ) {
        const findUser = await this.userRepository.findOne({
          where: {
            userId: message.mentions[0].user_id,
            user_type: EUserType.MEZON,
          },
        });
        userQuery = findUser.username;
      } else {
        userQuery = args.length ? args[0] : message.username;
      }

      //check fist arg
      const findUserArg = await this.userRepository
        .createQueryBuilder('user')
        .where(
          '(user.clan_nick = :query OR user.username = :query OR user.userId = :query)',
          { query: args[0] },
        )
        .orderBy(
          'CASE WHEN user.clan_nick = :query THEN 1 WHEN user.username = :query THEN 2 ELSE 3 END',
        )
        .getOne();
      if (findUserArg) {
        userQuery = findUserArg.username;
      }
    }

    const findUser = await this.userRepository.findOne({
      where: { username: userQuery, user_type: EUserType.MEZON },
    });

    if (!findUser)
      return this.replyMessageGenerate(
        {
          messageContent: EUserError.INVALID_USER,
          mk: [{ type: 'pre', s: 0, e: EUserError.INVALID_USER.length }],
        },
        message,
      );
    const clanProfile = await this.userClanProfileRepository.findOne({
      where: {
        userId: findUser.userId,
        clan_id: message.clan_id,
      },
    });

    const userAvatar = clanProfile?.clan_avatar || clanProfile?.avatar || findUser.avatar;

    if (!userAvatar) {
      const messageContent =
        'Not found or this person has not uploaded an avatar yet!';
      return this.replyMessageGenerate(
        {
          messageContent,
          mk: [{ type: 'pre', s: 0, e: messageContent.length }],
        },
        message,
      );
    }

    const embed: EmbedProps[] = [
      {
        color: getRandomColor(),
        title: `${clanProfile?.clan_nick || findUser.clan_nick || findUser.username}'s avatar`,
        author: {
          name: clanProfile?.clan_nick || findUser.clan_nick || findUser.username,
          icon_url: userAvatar,
          url: userAvatar,
        },
        image: {
          url: userAvatar,
          width: '400px',
          height: '400px',
        },
        timestamp: new Date().toISOString(),
        footer: {
          text: 'Powered by Mezon',
          icon_url:
            'https://play-lh.googleusercontent.com/bsmWP6NITo2u0FFQC8nD_K-pEX3tKPjItUAK85ccOI4Bq2qdhxdKBPHtbSJqrQDgrr0Bc-SXipyqpUsIposl=w480-h960-rw',
        },
      },
    ];

    return this.replyMessageGenerate(
      {
        embed,
      },
      message,
    );
  }
}
