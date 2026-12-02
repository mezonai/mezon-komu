import * as dotenv from 'dotenv';
dotenv.config();

import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { BotGateway } from './bot/events/bot.gateway';
import { VoiceUsersCacheService } from './bot/services/voiceUserCache.services';
// import { MentionSchedulerService } from './bot/scheduler/mention-scheduler.services';
import { setupSwagger } from './setup-swagger';
// import { KomubotrestService } from './bot/komubot-rest/komubot-rest.service';
// import { MentionSchedulerService } from './bot/scheduler/mention-scheduler.services';
// import { SendMessageSchedulerService } from './bot/scheduler/send-message-scheduler.services';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const corsOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(',')
        .map((origin) => origin.trim())
        .filter(Boolean)
    : false;
  app.enableCors({
    origin: corsOrigins,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
  });

  if (
    process.env.NODE_ENV !== 'production' ||
    process.env.ENABLE_SWAGGER === 'true'
  ) {
    setupSwagger(app);
  }
  const bot = app.get(BotGateway);
  bot.initEvent();
  await app
    .get(VoiceUsersCacheService)
    .initializeCache(process.env.KOMUBOTREST_CLAN_NCC_ID);

  // start cronjob machleo
  // const mentionSchedulerService = app.get(MentionSchedulerService);
  // await mentionSchedulerService.startCronJobs();

  // // start cronjob message note
  // const sendMessageSchedulerService = app.get(SendMessageSchedulerService);
  // await sendMessageSchedulerService.startCronJobs();

  // const komubotrestService = app.get(KomubotrestService);
  // await komubotrestService.startWatchingFolder();

  await app.listen(3000);
}
bootstrap();
