import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { ChannelMezon } from '../models';
import { VoiceUsersCacheService } from './voiceUserCache.services';

type RoomReservationMap = Map<string, number>;
type HolderReservationMap = Map<string, { channelId: string; expiresAt: number }>;
type RoomSequenceEntry = { count: number; expiresAt: number };
type VoiceChannelUser = {
  channel_id: string;
  user_ids?: string[];
};

export type EventRoomAllocationResult = {
  selectedChannel: ChannelMezon | null;
  requestedChannel: ChannelMezon | null;
  isRoomChanged: boolean;
  queueIndex: number;
};

@Injectable()
export class VoiceRoomAllocatorService {
  private readonly logger = new Logger(VoiceRoomAllocatorService.name);
  private readonly DEFAULT_ROOM_HOLD_MS = 5000;
  private readonly clanAllocationQueues = new Map<string, Promise<void>>();
  private readonly roomReservations = new Map<string, RoomReservationMap>();
  private readonly holderReservations = new Map<string, HolderReservationMap>();
  private readonly roomAllocationSequences = new Map<string, RoomSequenceEntry>();

  constructor(
    @InjectRepository(ChannelMezon)
    private channelRepository: Repository<ChannelMezon>,
    private voiceUsersService: VoiceUsersCacheService,
  ) {}

  private async runWithClanAllocationLock<T>(
    clanId: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const previous =
      this.clanAllocationQueues.get(clanId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.clanAllocationQueues.set(clanId, tail);

    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.clanAllocationQueues.get(clanId) === tail) {
        this.clanAllocationQueues.delete(clanId);
      }
    }
  }

  private cleanupExpiredSequences(now = Date.now()) {
    this.roomAllocationSequences.forEach((entry, key) => {
      if (entry.expiresAt <= now) {
        this.roomAllocationSequences.delete(key);
      }
    });
  }

  private nextRoomAllocationIndex(
    clanId: string,
    channelId: string,
    holdMs: number,
    isFirstClaim: boolean,
  ): number {
    const now = Date.now();
    this.cleanupExpiredSequences(now);
    const key = `${clanId}:${channelId}`;
    const existing = this.roomAllocationSequences.get(key);
    if (isFirstClaim || !existing || existing.expiresAt <= now) {
      this.roomAllocationSequences.set(key, {
        count: 1,
        expiresAt: now + holdMs,
      });
      return 1;
    }
    existing.count += 1;
    existing.expiresAt = Math.max(existing.expiresAt, now + holdMs);
    return existing.count;
  }

  private cleanupExpiredReservations(clanId: string) {
    const now = Date.now();

    const clanRoomReservations = this.roomReservations.get(clanId);
    if (clanRoomReservations) {
      clanRoomReservations.forEach((expiresAt, channelId) => {
        if (expiresAt <= now) {
          clanRoomReservations.delete(channelId);
        }
      });
      if (!clanRoomReservations.size) {
        this.roomReservations.delete(clanId);
      }
    }

    const clanHolderReservations = this.holderReservations.get(clanId);
    if (clanHolderReservations) {
      clanHolderReservations.forEach((reservation, holderId) => {
        if (reservation.expiresAt <= now) {
          clanHolderReservations.delete(holderId);
        }
      });
      if (!clanHolderReservations.size) {
        this.holderReservations.delete(clanId);
      }
    }
  }

  private isRoomReserved(clanId: string, channelId: string) {
    this.cleanupExpiredReservations(clanId);
    const clanReservations = this.roomReservations.get(clanId);
    const expiresAt = clanReservations?.get(channelId);
    return !!expiresAt && expiresAt > Date.now();
  }

  private getHolderReservation(clanId: string, holderId: string) {
    this.cleanupExpiredReservations(clanId);
    return this.holderReservations.get(clanId)?.get(holderId);
  }

  private releaseHolderReservation(clanId: string, holderId: string) {
    this.cleanupExpiredReservations(clanId);
    const clanHolderReservations = this.holderReservations.get(clanId);
    const currentReservation = clanHolderReservations?.get(holderId);
    if (!currentReservation) return;

    clanHolderReservations.delete(holderId);
    if (!clanHolderReservations.size) {
      this.holderReservations.delete(clanId);
    }

    const clanRoomReservations = this.roomReservations.get(clanId);
    clanRoomReservations?.delete(currentReservation.channelId);
    if (clanRoomReservations && !clanRoomReservations.size) {
      this.roomReservations.delete(clanId);
    }
  }

  private getVoiceUserIds(voiceChannelUser: VoiceChannelUser) {
    return voiceChannelUser.user_ids?.filter(Boolean) ?? [];
  }

  reserveRoom(
    clanId: string,
    channelId: string,
    holdMs = this.DEFAULT_ROOM_HOLD_MS,
    holderId?: string,
  ) {
    this.cleanupExpiredReservations(clanId);
    const now = Date.now();
    const expiresAt = now + holdMs;
    const clanRoomReservations = this.roomReservations.get(clanId) ?? new Map();

    if (holderId) {
      const clanHolderReservations =
        this.holderReservations.get(clanId) ?? new Map();
      const currentReservation = clanHolderReservations.get(holderId);
      if (currentReservation?.channelId && currentReservation.channelId !== channelId) {
        clanRoomReservations.delete(currentReservation.channelId);
      }
      clanHolderReservations.set(holderId, { channelId, expiresAt });
      this.holderReservations.set(clanId, clanHolderReservations);
    }

    clanRoomReservations.set(channelId, expiresAt);
    this.roomReservations.set(clanId, clanRoomReservations);
  }

  releaseRoomReservation(clanId: string, channelId: string) {
    if (!clanId || !channelId) return;
    const clanRoomReservations = this.roomReservations.get(clanId);
    clanRoomReservations?.delete(channelId);
    if (clanRoomReservations && !clanRoomReservations.size) {
      this.roomReservations.delete(clanId);
    }

    const clanHolderReservations = this.holderReservations.get(clanId);
    if (clanHolderReservations) {
      clanHolderReservations.forEach((reservation, holderId) => {
        if (reservation.channelId === channelId) {
          clanHolderReservations.delete(holderId);
        }
      });
      if (!clanHolderReservations.size) {
        this.holderReservations.delete(clanId);
      }
    }
  }

  pickRandomPreferredChannel(listVoiceChannelAvalable: ChannelMezon[]) {
    const listType10 = listVoiceChannelAvalable.filter(
      (item) => item.channel_type === 10,
    );
    const listType4 = listVoiceChannelAvalable.filter(
      (item) => item.channel_type === 4,
    );

    if (listType10.length > 0) {
      const randomIndex = Math.floor(Math.random() * listType10.length);
      return listType10[randomIndex];
    }
    if (listType4.length > 0) {
      const randomIndex = Math.floor(Math.random() * listType4.length);
      return listType4[randomIndex];
    }
    return null;
  }

  private async getVoiceChannelsState(clanId: string) {
    let listChannelVoiceUsers: VoiceChannelUser[] = [];
    try {
      listChannelVoiceUsers = await this.voiceUsersService.listMezonVoiceUsers(clanId);
    } catch (error) {
      this.logger.warn(`listMezonVoiceUsers failed for clan=${clanId}: ${String(error)}`);
      return { allVoiceChannels: [], availableVoiceChannels: [] };
    }

    const allVoiceChannels = await this.channelRepository.find({
      where: {
        channel_type: In([4, 10]),
        clan_id: clanId,
      },
    });
    const listVoiceChannelIdUsed = new Set<string>();
    listChannelVoiceUsers.forEach((item) => {
      if (item?.channel_id && this.getVoiceUserIds(item).length) {
        listVoiceChannelIdUsed.add(item.channel_id);
      }
    });
    this.logger.debug(
      `voice channel users clan=${clanId} channels=${listChannelVoiceUsers
        .map((item) => `${item.channel_id}:${this.getVoiceUserIds(item).length}`)
        .join(',')}`,
    );
    const availableVoiceChannels = allVoiceChannels.filter(
      (item) =>
        !listVoiceChannelIdUsed.has(item.channel_id) &&
        !this.isRoomReserved(clanId, item.channel_id),
    );
    return { allVoiceChannels, availableVoiceChannels };
  }

  async getAvailableVoiceChannels(clanId: string) {
    const { availableVoiceChannels } = await this.getVoiceChannelsState(clanId);
    return availableVoiceChannels;
  }

  async allocateRoomForEvent(
    clanId: string,
    preferredChannelIds?: string[],
    holdMs = this.DEFAULT_ROOM_HOLD_MS,
  ): Promise<EventRoomAllocationResult> {
    return this.runWithClanAllocationLock(clanId, async () => {
      const { allVoiceChannels, availableVoiceChannels } =
        await this.getVoiceChannelsState(clanId);
      const normalizedPreferredIds = (preferredChannelIds ?? []).filter(Boolean);

      let requestedChannel: ChannelMezon | null = null;
      for (const preferredId of normalizedPreferredIds) {
        const matched = allVoiceChannels.find(
          (item) => item.channel_id === preferredId,
        );
        if (matched) {
          requestedChannel = matched;
          break;
        }
      }

      let selectedChannel: ChannelMezon | null = null;
      let isRoomChanged = false;
      let queueIndex = 1;

      if (requestedChannel) {
        const matchedAvailable = availableVoiceChannels.find(
          (item) => item.channel_id === requestedChannel.channel_id,
        );
        if (matchedAvailable) {
          selectedChannel = matchedAvailable;
          isRoomChanged = false;
          queueIndex = this.nextRoomAllocationIndex(
            clanId,
            requestedChannel.channel_id,
            holdMs,
            true,
          );
        } else {
          isRoomChanged = true;
          queueIndex = this.nextRoomAllocationIndex(
            clanId,
            requestedChannel.channel_id,
            holdMs,
            false,
          );
          selectedChannel = this.pickRandomPreferredChannel(
            availableVoiceChannels,
          );
        }
      } else {
        selectedChannel = this.pickRandomPreferredChannel(
          availableVoiceChannels,
        );
      }

      if (selectedChannel?.channel_id) {
        this.reserveRoom(clanId, selectedChannel.channel_id, holdMs);
      }

      return {
        selectedChannel,
        requestedChannel,
        isRoomChanged,
        queueIndex,
      };
    });
  }

  async allocatePreferredRoom(
    clanId: string,
    holderId?: string,
    holdMs = this.DEFAULT_ROOM_HOLD_MS,
    preferredChannelIds?: string[],
  ) {
    return this.runWithClanAllocationLock(clanId, async () => {
      let previousChannelId: string | undefined;
      if (holderId) {
        const existingReservation = this.getHolderReservation(clanId, holderId);
        if (existingReservation?.channelId) {
          previousChannelId = existingReservation.channelId;
          this.releaseHolderReservation(clanId, holderId);
        }
      }

      const listVoiceChannelAvalable = await this.getAvailableVoiceChannels(clanId);
      const normalizedPreferredIds = (preferredChannelIds ?? []).filter(Boolean);
      let selectedChannel: ChannelMezon | null = null;
      for (const preferredId of normalizedPreferredIds) {
        const matched = listVoiceChannelAvalable.find(
          (item) => item.channel_id === preferredId,
        );
        if (matched) {
          selectedChannel = matched;
          break;
        }
      }

      if (!selectedChannel) {
        const listVoiceChannelPreferred =
          previousChannelId && listVoiceChannelAvalable.length > 1
            ? listVoiceChannelAvalable.filter(
                (item) => item.channel_id !== previousChannelId,
              )
            : listVoiceChannelAvalable;
        selectedChannel = this.pickRandomPreferredChannel(
          listVoiceChannelPreferred.length
            ? listVoiceChannelPreferred
            : listVoiceChannelAvalable,
        );
      }

      if (selectedChannel?.channel_id) {
        this.reserveRoom(clanId, selectedChannel.channel_id, holdMs, holderId);
      }
      return selectedChannel;
    });
  }
}
