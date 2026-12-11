import { ChannelMessage } from 'mezon-sdk';
import { Command } from 'src/bot/base/commandRegister.decorator';
import { CommandMessage } from '../../abstracts/command.abstract';
import { ClientConfigService } from 'src/bot/config/client-config.service';
import { AxiosClientService } from 'src/bot/services/axiosClient.services';
import { InjectRepository } from '@nestjs/typeorm';
import { User, UserClanProfile } from 'src/bot/models';
import { Repository, IsNull } from 'typeorm';
import { EmbedProps, EUserType, MEZON_EMBED_FOOTER } from 'src/bot/constants/configs';
import { EUserError } from 'src/bot/constants/error';
import moment from 'moment';
import { getRandomColor } from 'src/bot/utils/helper';

// TODO: canot get user data from MEZON
@Command('userinfo')
export class UserInfoCommand extends CommandMessage {
  private readonly adminUserIds = [
    '1827994776956309504',
    '1779815181480628224',
  ];

  constructor(
    private readonly clientConfigService: ClientConfigService,
    private readonly axiosClientService: AxiosClientService,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    @InjectRepository(UserClanProfile)
    private userClanProfileRepository: Repository<UserClanProfile>,
  ) {
    super();
  }

  async execute(args: string[], message: ChannelMessage) {
    let userQuery = '';
    if (Array.isArray(message.references) && message.references.length) {
      userQuery = message.references[0].message_sender_username;
    } else {
      if (
        Array.isArray(message.mentions) &&
        message.mentions.length &&
        args[0]?.startsWith('@')
      ) {
        const findUser = await this.userRepository.findOne({
          where: [
            {
              userId: message.mentions[0].user_id,
              user_type: EUserType.MEZON,
            },
            {
              userId: message.mentions[0].user_id,
              user_type: IsNull(),
            },
          ],
        });
        userQuery = findUser?.userId;
      } else {
        userQuery = args.length ? args[0] : message.sender_id;
      }

      const emailWithDomain = args[0]?.includes('@')
        ? args[0]
        : `${args[0]}@ncc.asia`;

      //check fist arg
      const findUserArg = await this.userRepository
        .createQueryBuilder('user')
        .where(
          '(user.clan_nick = :query OR user.username = :query OR user.userId = :query OR user.email = :query OR user.email = :emailWithDomain OR user.display_name = :query)',
          { query: args[0], emailWithDomain },
        )
        .andWhere('(user.user_type = :userType OR user.user_type IS NULL)', {
          userType: EUserType.MEZON,
        })
        .orderBy(
          'CASE WHEN user.clan_nick = :query THEN 1 WHEN user.username = :query THEN 2 WHEN user.email = :query THEN 3 ELSE 4 END',
        )
        .getOne();
      if (findUserArg) {
        userQuery = findUserArg.userId;
      }
    }

    if (!userQuery) {
      return this.replyMessageGenerate(
        {
          messageContent: EUserError.INVALID_USER,
          mk: [{ type: 'pre', s: 0, e: EUserError.INVALID_USER.length }],
        },
        message,
      );
    }

    const emailWithDomainUserQuery = userQuery.includes('@')
      ? userQuery
      : `${userQuery}@ncc.asia`;

    const findUser = await this.userRepository
      .createQueryBuilder('user')
      .where(
        '(user.clan_nick = :query OR user.username = :query OR user.userId = :query OR user.email = :query OR user.email = :emailWithDomain OR user.display_name = :query)',
        { query: userQuery, emailWithDomain: emailWithDomainUserQuery },
      )
      .andWhere('(user.user_type = :userType OR user.user_type IS NULL)', {
        userType: EUserType.MEZON,
      })
      .getOne();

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

    const username =
      clanProfile?.clan_nick ||
      findUser.clan_nick ||
      findUser.email ||
      findUser.username ||
      '';

    const cleanUsername = username.replace(/@ncc\.asia$/i, '').toLowerCase();
    const email = cleanUsername + '@ncc.asia';
    const { wiki, project, projectApiSecretCode } = this.clientConfigService;
    const httpsAgent = this.clientConfigService.https;
    const headers = {
      securityCode: projectApiSecretCode,
      'X-Secret-Key': projectApiSecretCode,
    };

    const [userResult, pmResult] = await Promise.allSettled([
      this.axiosClientService.get(`${wiki.api_url}${email}`, {
        httpsAgent,
        headers,
      }),
      this.axiosClientService.get(`${project.getPMOfUser}?email=${email}`, {
        httpsAgent,
        headers
      }),
    ]);

    const formatApiError = (reason: any) => {
      const status = reason?.response?.status ?? 'unknown';
      const msg =
        reason?.response?.data?.error?.message ||
        reason?.response?.data?.message ||
        reason?.message ||
        'Unknown error';
      return `status: ${status} - ${msg}`;
    };

    const userData =
      userResult.status === 'fulfilled' ? userResult.value : null;
    const pmData = pmResult.status === 'fulfilled' ? pmResult.value : null;
    const apiErrors = [
      userResult.status === 'rejected'
        ? `Employee API (${formatApiError(userResult.reason)})`
        : null,
      pmResult.status === 'rejected'
        ? `Project API (${formatApiError(pmResult.reason)})`
        : null,
    ].filter(Boolean);

    const isAdmin =
      this.adminUserIds.includes(message.sender_id) ||
      (!!this.clientConfigService.komubotrestAdminId &&
        message.sender_id === this.clientConfigService.komubotrestAdminId);
    const projectData = pmData?.data?.result?.[0];
    const projectInfo = projectData
      ? `${projectData?.projectName} (${projectData?.projectCode}) - PM ${projectData?.pm?.fullName || 'Unknown'}`
      : '';
    const showApiError = isAdmin && apiErrors.length > 0;
    const projectFieldValue = [
      projectData
        ? projectInfo
        : !showApiError
          ? '(no information)'
          : null,
      showApiError ? `(error api: ${apiErrors.join(' | ')})` : null,
    ]
      .filter(Boolean)
      .join('\n');

    const accountCreatedAt = findUser.createdAt
      ? moment(parseInt(findUser.createdAt.toString())).utcOffset(420)
      : null;

    const phoneNumber =
      (userData as any)?.data?.result?.phoneNumber ?? '(no information)';
    const fullName =
      (userData as any)?.data?.result?.employeeName ?? '(no information)';
    const userAvatar = clanProfile?.clan_avatar || clanProfile?.avatar || findUser.avatar;

    const embed: EmbedProps[] = [
      {
        color: getRandomColor(),
        title: `${clanProfile?.clan_nick || findUser.clan_nick || findUser.username}'s infomation`,
        author: {
          name: clanProfile?.clan_nick || findUser.clan_nick || findUser.username,
          icon_url: userAvatar,
          url: userAvatar,
        },
        thumbnail: {
          url: userAvatar,
        },
        fields: [
          {
            name: `• Id`,
            value: `  ${findUser.userId}`,
          },
          {
            name: `• Username`,
            value: `  ${findUser.username}`,
          },
          {
            name: `• Clan Nick`,
            value: `  ${clanProfile?.clan_nick || findUser.clan_nick || '(no information)'}`,
          },
          {
            name: `• Full Name`,
            value: `  ${fullName}`,
          },
          {
            name: `• Account creation`,
            value: `  ${accountCreatedAt
                ? `${accountCreatedAt.format('HH:mm DD-MM-YYYY')} (${accountCreatedAt.fromNow()})`
                : '(no information)'
              }`,
          },
          {
            name: `• Phone`,
            value: `  ${phoneNumber}`,
          },
          {
            name: `• Project`,
            value: `  ${projectFieldValue}`,
          },
        ],
        timestamp: new Date().toISOString(),
        footer: MEZON_EMBED_FOOTER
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
