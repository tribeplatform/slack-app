import { NextFunction, Request, Response } from 'express';

import { Types } from '@tribeplatform/gql-client';
import { createLogger, logger } from '@/utils/logger';
import { SERVER_URL } from '@/config';
import SlackService, { UpdateMessagePayload } from '@/services/slack.services';
import IncomingWebhookModel from '@/models/incomingWebhook.model';
import { decryptConnectionSecrets } from '@/utils/connectionSecrets';
import { IncomingWebhook as IncomingWebhookType } from '@/interfaces/incoming-webhook.interface';
import { getNetworkHostnames, resolveRedirect, signConnectToken } from '@/utils/auth';
import { getNetwork, getTribeClient, listMemberByIds } from '@/utils/tribe_client';
import { uniq, toMap } from '@utils/util';
import { Member } from '@tribeplatform/gql-client/types';
import { Logger } from '@tribeplatform/node-logger'

const AUTH_URL = `${SERVER_URL}/api/slack/webhook/auth`;

const DEFAULT_SETTINGS = {
  webhooks: [],
  authUrl: AUTH_URL,
};

// Credentials must never be part of GET_SETTINGS: its output is readable by any member and guest of the community.
const SECRET_SETTING_KEYS = ['jwt', 'connectUrl'];

class WebhookController {
  private readonly logger: Logger
  constructor(){
    this.logger = createLogger(WebhookController.name)
  }
  public index = async (req: Request, res: Response, next: NextFunction) => {
    const input = req.body;
    try {
      if (input.data?.challenge) {
        return res.json({
          type: 'TEST',
          status: 'SUCCEEDED',
          data: {
            challenge: req.body?.data?.challenge,
          },
        });
      }
      let result: any = {
        type: input.type,
        status: 'SUCCEEDED',
        data: {},
      };

      this.logger.log(`Incoming webhook type=${input?.type} networkId=${input?.networkId} event=${input?.data?.name || ''}`);

      switch (input.type) {
        case 'GET_SETTINGS':
          result = await this.getSettings(input);
          break;
        case 'UPDATE_SETTINGS':
          result = await this.updateSettings(input);
          break;
        case 'SUBSCRIPTION':
          result = await this.handleSubscription(input);
          break;
        case 'APP_UNINSTALLED':
          result = await this.uninstall(input);
          break;
      }
      res.status(200).json(result);
    } catch (error) {
      this.logger.error(error);
      return res.status(200).json({
        type: input.type,
        status: 'FAILED',
        data: {},
      });
    }
  };

  /**
   *
   * @param input
   * @returns { type: input.type, status: 'SUCCEEDED', data: {} }
   * TODO: Elaborate on this function
   */
  private async getSettings(input) {
    const { networkId } = input;
    const currentSettings = input.currentSettings[0]?.settings || {};
    let defaultSettings;
    const webhooks = await IncomingWebhookModel.find({
      networkId,
    })
      .select('_id channel spaceIds teamName events id userId memberId tokenInactiveAt')
      .lean();

    switch (input.context) {
      case Types.PermissionContext.NETWORK:
        defaultSettings = DEFAULT_SETTINGS;
        break;
      default:
        defaultSettings = {};
    }
    const spaceIds = uniq(
      webhooks
        .filter(webhook => !!webhook.spaceIds.length)
        .map(webhook => webhook.spaceIds)
        .flat(),
    );
    const memberIds = uniq(webhooks.filter(webhook => !!webhook.memberId).map(webhook => webhook.memberId));
    let spaces = new Map();
    let members = new Map();
    if (spaceIds.length || memberIds.length) {
      const tribeClient = await getTribeClient({ networkId });
      spaces = toMap(await tribeClient.spaces.listByIds({ ids: spaceIds }, 'basic'), 'id');
      members = toMap(await listMemberByIds({ ids: memberIds }, tribeClient), 'id');
    }
    const settings = {
      ...defaultSettings,
      ...currentSettings,
      ...{
        webhooks: webhooks.map((webhook: IncomingWebhookType & { id: string; space: Types.Space; member: Types.Member }) => {
          webhook.id = webhook._id.toString();
          if (webhook?.spaceIds?.length) {
            let spaceId = webhook?.spaceIds[0];
            if (spaces.get(spaceId)) webhook.space = spaces.get(spaceId);
          }
          if (webhook?.memberId) {
            if (members.get(webhook?.memberId)) webhook.member = members.get(webhook?.memberId);
          }
          delete webhook._id;
          return webhook;
        }),
      },
    };
    for (const key of SECRET_SETTING_KEYS) delete settings[key];
    return {
      type: input.type,
      status: 'SUCCEEDED',
      data: settings,
    };
  }

  /**
   *
   * @param input
   * @returns { type: input.type, status: 'SUCCEEDED', data: {} }
   * TODO: Elaborate on this function
   */
  private async updateSettings(input) {
    const { networkId } = input;
    const action = input?.data?.settings?.action;
    const payload = input?.data?.settings?.payload;
    switch (action) {
      case 'GET_CONNECT_URL':
        return this.getConnectUrl(input);
      case 'DELETE_WEBHOOK':
      case 'UPDATE_WEBHOOK':
        const _id = payload?.id;
        if (!_id) {
          return {
            type: input.type,
            status: 'FAILED',
            data: {},
          };
        }
        const webhook = await IncomingWebhookModel.findOne({ networkId, _id });
        if (action === 'DELETE_WEBHOOK') {
          await webhook.remove();
        } else {
          const fields = ['events', 'spaceIds'];
          for (let field of fields) {
            if (typeof payload[field] != 'undefined') webhook[field] = payload[field];
          }
          await webhook.save();
        }
        break;
    }
    // Nothing is returned in `data.toStore`, so Bettermode does not persist anything for these actions.
    return {
      type: input.type,
      status: 'SUCCEEDED',
      data: {},
    };
  }

  /**
   * Issues a short-lived URL that starts the Slack OAuth flow for the network.
   * UPDATE_SETTINGS is only callable by network admins and its `data` (outside `toStore`) is returned to the caller only.
   */
  private async getConnectUrl(input) {
    const { networkId } = input;
    const payload = input?.data?.settings?.payload || {};
    if (typeof payload.memberId !== 'string' || !payload.memberId.length) {
      return {
        type: input.type,
        status: 'FAILED',
        errorMessage: '"memberId" is required to connect a Slack channel.',
        data: {},
      };
    }
    const spaceIds = Array.isArray(payload.spaceIds)
      ? payload.spaceIds.filter(id => typeof id === 'string' && id.length).join(',')
      : typeof payload.spaceIds === 'string'
      ? payload.spaceIds
      : undefined;
    let hostnames: string[] = [];
    try {
      const tribeClient = await getTribeClient({ networkId });
      hostnames = getNetworkHostnames(await tribeClient.network.get('basic'));
    } catch (err) {
      this.logger.error(`Unable to load the network domains for networkId=${networkId}`);
    }
    const token = signConnectToken({
      networkId,
      memberId: payload.memberId,
      spaceIds: spaceIds || undefined,
      redirect: resolveRedirect(payload.redirect, hostnames),
    });
    return {
      type: input.type,
      status: 'SUCCEEDED',
      data: {
        connectUrl: `${AUTH_URL}?jwt=${encodeURIComponent(token)}`,
      },
    };
  }

  /**
   *
   * @param input
   * @returns { type: input.type, status: 'SUCCEEDED', data: {} }
   * TODO: Elaborate on this function
   */
  private async handleSubscription(input) {
    const { networkId } = input as { networkId: string };
    // The token and webhook URL are stored encrypted; decrypt them before sending.
    const webhooks: IncomingWebhookType[] = (await IncomingWebhookModel.find({ networkId }).lean()).map(decryptConnectionSecrets);
    const { object } = input?.data as { object: any; networkId: string };
    const spaceId = object?.spaceId;
    const webhookUrls = webhooks
      .filter(webhook => !webhook?.tokenInactiveAt)
      .filter(webhook => webhook?.events?.indexOf(input?.data?.name) !== -1)
      .filter(webhook => {
        if (spaceId) return !webhook.spaceIds.length || webhook.spaceIds.indexOf(spaceId) !== -1;
        if (!spaceId && webhook.spaceIds.length) return false;
        return webhook;
      });
    if (webhookUrls.length) {
      let skip = false;
      const tribeClient = await getTribeClient({ networkId });
      const network = await getNetwork(networkId, tribeClient);
      const payload: UpdateMessagePayload = {
        event: input?.data?.name,
        network,
        context: true,
      };
      let memberId: string;
      let spaceId: string;
      let postId: string;
      let actorId: string;
      switch (input?.data?.name) {
        case 'post.published':
          postId = (object as Types.Post)?.id;
          actorId = (object as Types.Post)?.createdById;
          memberId = (object as Types.Post)?.createdById;
          spaceId = (object as Types.Post)?.spaceId;
          break;
        case 'moderation.created':
        case 'moderation.accepted':
        case 'moderation.rejected':
          if (object.entityType === Types.ModerationEntityType.POST) postId = object.entityId;
          else if (object.entityType === Types.ModerationEntityType.MEMBER) memberId = object.createdById;
          spaceId = object?.spaceId;
          actorId = object?.moderatorId;
          break;
        case 'space_membership.created':
        case 'space_membership.deleted':
          memberId = object?.memberId;
          spaceId = object?.spaceId;
          actorId = input?.data?.actor?.id;
          payload.context = false;
          break;
        case 'space_join_request.created':
        case 'space_join_request.accepted':
          memberId = object?.memberId;
          spaceId = object?.spaceId;
          actorId = object?.updatedById;
          payload.context = false;
          break;
        case 'member_invitation.created':
          payload.member = {
            id: object?.id,
            email: object?.inviteeEmail,
            name: object?.inviteeName ? `${object?.inviteeName} (${object?.inviteeEmail})` : object?.inviteeEmail,
            createdAt: object?.createdAt,
            networkId: object?.networkId,
          } as Types.Member;
          actorId = object?.inviterId;
          payload.context = false;
          break;
        case 'member.verified':
          memberId = (object as Types.Member)?.id;
          payload.context = false;
          break;
      }
      if (memberId) {
        const member = await tribeClient.query({name: 'member', args: {variables: {id: memberId}, fields: {profilePicture: 'all'}}})
        payload.member = member;
        if (this.isDeleted(member)) skip = true;
        if (input?.data?.name === 'space_membership.created' && memberId === actorId && this.isRecentlyJoined(member, input?.data?.time)) {
          skip = true;
        }
      }
      if (spaceId) {
        const space = await tribeClient.query({name: 'space', args: {variables: {id: spaceId}, fields: {image: 'all'}}})
        payload.space = space;
      }
      if (actorId) {
        // post.published (the most common event) has the author as both member and actor; don't fetch it twice.
        payload.actor =
          actorId === memberId && payload.member
            ? payload.member
            : await tribeClient.query({ name: 'member', args: { variables: { id: actorId }, fields: {} } });
      }
      if (postId) {
        const post = await tribeClient.query({name: 'post', args: {variables: {id: postId}, fields: {repliedTos: {}}}})
        payload.post = post;
      }
      if (!skip) {
        // Not awaited on purpose; never let a Slack failure become an unhandled rejection (which exits the process).
        webhookUrls.forEach(({ accessToken, channelId }) =>
          new SlackService(accessToken).sendSlackMessage(channelId, payload).catch(err => this.logger.error(err)),
        );
      }
    }
    return {
      type: input.type,
      status: 'SUCCEEDED',
      data: {},
    };
  }

  /**
   *
   * @param input
   * @returns { type: input.type, status: 'SUCCEEDED', data: {} }
   * TODO: Elaborate on this function
   */
  private async uninstall(input) {
    const { networkId } = input as { networkId: string };
    await IncomingWebhookModel.deleteMany({
      networkId,
    }).lean();
    return {
      type: input.type,
      status: 'SUCCEEDED',
      data: {},
    };
  }
  private isRecentlyJoined(member: Member, time: string) {
    return Math.abs(new Date().getTime() - new Date(member.createdAt).getTime()) < 50 * 1000;
  }
  private isDeleted(member: Member): boolean {
    return member.name === 'Deleted Member'
  }
}

export default WebhookController;
