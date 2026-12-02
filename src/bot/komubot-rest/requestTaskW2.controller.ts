import {
  Body,
  Controller,
  Headers,
  HttpException,
  HttpStatus,
  Post,
} from '@nestjs/common';
import { ApiResponse } from '@nestjs/swagger';
import { KomuService } from '../services/komu.services';
import {
  EmbedProps,
  EPMTaskW2Type,
  EUserType,
  MEZON_EMBED_FOOTER,
} from '../constants/configs';
import { EButtonMessageStyle, EMessageComponentType } from 'mezon-sdk';
import { InjectRepository } from '@nestjs/typeorm';
import { User } from '../models';
import { Repository } from 'typeorm';
import { getRandomColor } from '../utils/helper';
@Controller('sendW2TaskToUser')
export class RequestTaskW2Controller {
  constructor(
    @InjectRepository(User)
    private userRepository: Repository<User>,
    private readonly komuService: KomuService,
  ) {}
  @Post()
  async sendWFHRequest(
    @Body() userRequestDto,
    @Headers('x-secret-key') secretKey: string,
  ) {
    const EXPECTED_SECRET_KEY = process.env.W2_TASK_X_SECRET_KEY;
    if (
      !EXPECTED_SECRET_KEY ||
      !secretKey ||
      secretKey !== EXPECTED_SECRET_KEY
    ) {
      throw new HttpException(
        'Unauthorized: Invalid secret key.',
        HttpStatus.UNAUTHORIZED,
      );
    }

    if (!userRequestDto?.task?.Tasks?.Name || !userRequestDto?.task?.Input?.Request) {
      throw new HttpException(
        'Invalid request payload.',
        HttpStatus.BAD_REQUEST,
      );
    }

    let data = [];
    switch (userRequestDto.task.Tasks.Name) {
      case EPMTaskW2Type.CHANGE_OFFICE:
        data = [
          {
            name: 'Current Office',
            value: userRequestDto.task.Input.Request.CurrentOffice,
            inline: true,
          },
          {
            name: 'Destination Office',
            value: userRequestDto.task.Input.Request.DestinationOffice,
            inline: true,
          },
          {
            name: 'Content',
            value: userRequestDto.task.Input.Request.Content,
            inline: true,
          },
          {
            name: 'Start Date',
            value: userRequestDto.task.Input.Request.StartDate,
            inline: true,
          },
          {
            name: 'End Date',
            value: userRequestDto.task.Input.Request.EndDate,
            inline: true,
          },
        ];
        break;
      case EPMTaskW2Type.ADVANCE_PAYMENT:
        data = [
          {
            name: 'Amount Of Money',
            value: userRequestDto.task.Input.Request.AmountOfMoney,
            inline: true,
          },
          {
            name: 'Reason',
            value: userRequestDto.task.Input.Request.Reason,
            inline: true,
          },
          {
            name: 'Start Day',
            value: userRequestDto.task.Input.Request.StartDay,
            inline: true,
          },
        ];
        break;
      case EPMTaskW2Type.OFFICE_EQUIPMENT:
        data = [
          {
            name: 'Current Office',
            value: userRequestDto.task.Input.Request.CurrentOffice,
            inline: true,
          },
          {
            name: 'Equipment',
            value: userRequestDto.task.Input.Request.Equipment,
            inline: true,
          },
          {
            name: 'Reason',
            value: userRequestDto.task.Input.Request.Reason,
            inline: true,
          },
        ];
        break;
      case EPMTaskW2Type.DEVICE:
        data = [
          {
            name: 'Current Office',
            value: userRequestDto.task.Input.Request.CurrentOffice,
            inline: true,
          },
          {
            name: 'Project',
            value: userRequestDto.task.Input.Request.Project,
            inline: true,
          },
          {
            name: 'Device',
            value: userRequestDto.task.Input.Request.Device,
            inline: true,
          },
          {
            name: 'Reason',
            value: userRequestDto.task.Input.Request.Reason,
            inline: true,
          },
        ];
        break;
      case EPMTaskW2Type.PROBATIONARY_CONFIRMATION:
        data = [
          {
            name: 'Staff',
            value: userRequestDto.task.Input.Request.Staff,
            inline: true,
          },
          {
            name: 'Current Office',
            value: userRequestDto.task.Input.Request.CurrentOffice,
            inline: true,
          },
          {
            name: 'Project',
            value: userRequestDto.task.Input.Request.Project,
            inline: true,
          },
          {
            name: 'Content',
            value: userRequestDto.task.Input.Request.Content,
            inline: true,
          },
          {
            name: 'Start Date',
            value: userRequestDto.task.Input.Request.StartDate,
            inline: true,
          },
          {
            name: 'End Date',
            value: userRequestDto.task.Input.Request.EndDate,
            inline: true,
          },
        ];
        break;
      case EPMTaskW2Type.RESIGNATION:
        data = [
          {
            name: 'Desired Last Working Day',
            value: userRequestDto.task.Input.Request.DesiredLastWorkingDay,
            inline: true,
          },
          {
            name: 'Reason',
            value: userRequestDto.task.Input.Request.Reason,
            inline: true,
          },
        ];
        break;
      case EPMTaskW2Type.UNLOCK_TIMESHEET:
        data = [
          {
            name: 'Time Unlock',
            value: userRequestDto.task.Input.Request.TimeUnlock,
            inline: true,
          },
          {
            name: 'Reason',
            value: userRequestDto.task.Input.Request.Reason,
            inline: true,
          },
        ];
        break;
      case EPMTaskW2Type.WFH:
        data = [
          {
            name: 'Project',
            value: userRequestDto?.task.Input?.Request.Project,
            inline: true,
          },
          {
            name: 'Current Office',
            value: userRequestDto.task.Input.Request.CurrentOffice,
            inline: true,
          },
          {
            name: 'Reason',
            value: userRequestDto.task.Input.Request.Reason,
            inline: true,
          },
          {
            name: 'Dates',
            value: userRequestDto.task.Input.Request.Dates,
            inline: true,
          },
        ];
        break;
      default:
        throw new HttpException(
          `Unknown request type: ${userRequestDto.task.Tasks.Name}`,
          HttpStatus.BAD_REQUEST,
        );
    }

    const findUser = await this.userRepository.findOne({
      where: { username: userRequestDto.username, user_type: EUserType.MEZON },
    });
    if (!findUser) {
      throw new HttpException('User not found.', HttpStatus.NOT_FOUND);
    }

    const requestFields = data.map((req) => ({
      name: req.name,
      value: req.value,
      inline: req.inline,
    }));
    const msg = '!';
    const components = [
      {
        components: [
          {
            id: `Reject_${userRequestDto?.task?.Tasks.Name}_${new Date(userRequestDto?.task?.Tasks.CreationTime).toLocaleDateString('vi-VN')}_${userRequestDto.task.Tasks.Id}`,
            type: EMessageComponentType.BUTTON,
            component: {
              label: `Reject`,
              style: EButtonMessageStyle.SECONDARY,
            },
          },
          {
            id: `Approve_${userRequestDto?.task?.Tasks.Name}_${new Date(userRequestDto?.task.Tasks.CreationTime).toLocaleDateString('vi-VN')}_${userRequestDto.task.Tasks.Id}`,
            type: EMessageComponentType.BUTTON,
            component: {
              label: `Approve`,
              style: EButtonMessageStyle.SUCCESS,
            },
          },
        ],
      },
    ];

    const embed: EmbedProps[] = [
      {
        color: getRandomColor(),
        title: `${userRequestDto?.task.Tasks.Name} - ${new Date(userRequestDto?.task.Tasks.CreationTime).toLocaleDateString('vi-VN')}`,
        fields: [
          {
            name: 'REQUEST INPUT:',
            value: '',
          },
          ...requestFields,
          {
            name: 'REQUEST USER:',
            value: '',
          },
          {
            name: 'Name',
            value: userRequestDto?.task.Input.RequestUser.Name,
            inline: true,
          },
          {
            name: 'Email',
            value: userRequestDto?.task.Input.RequestUser.Email,
            inline: true,
          },
          {
            name: 'Branch name',
            value: userRequestDto?.task.Input.RequestUser.BranchName,
            inline: true,
          },
          {
            name: 'DETAILS:',
            value: '',
          },
          {
            name: 'Email assignment',
            value: userRequestDto?.task?.EmailTo.join(', '),
            inline: true,
          },
          {
            name: 'Request template',
            value: userRequestDto?.task?.Tasks.Name,
            inline: true,
          },
          {
            name: 'Status',
            value: 'Pending',
            inline: true,
          },

          {
            name: 'Creation time',
            value: new Date(
              userRequestDto?.task.Tasks?.CreationTime,
            ).toLocaleDateString('vi-VN'),
            inline: true,
          },
        ],
        timestamp: new Date().toISOString(),
        footer: MEZON_EMBED_FOOTER,
      },
    ];

    try {
      await this.komuService.sendMessageKomuToUser(
        msg,
        findUser.userId,
        true,
        false,
        components,
        embed,
      );
    } catch (error) {
      console.error(
        error,
      );
    }
  }
}
