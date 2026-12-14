import { CLIENT_ID, CLIENT_SECRET, GRAPHQL_URL, SLACK_CLIENT_ID, SLACK_CLIENT_SECRET } from '@config';

import passport from 'passport';
import express from 'express';
import IncomingWebhookModel from '@/models/incomingWebhook.model';
import { encryptConnectionSecrets } from '@/utils/connectionSecrets';
import { IncomingWebhook as IncomingWebhookType } from '@/interfaces/incoming-webhook.interface';
import { createLogger } from '@/utils/logger';
import SlackService from '@/services/slack.services';
import { verifyOAuthState } from '@/utils/auth';
import { GlobalClient, Types } from '@tribeplatform/gql-client';

const logger = createLogger('PassportMiddleware')

const SlackStrategy = require('passport-slack').Strategy;
const DEFAULT_EVENTS = [
  'post.published',
  'moderation.created',
  'moderation.accepted',
  'moderation.rejected',
  'space_membership.created',
  // 'space_membership.deleted',
  'space_join_request.created',
  'space_join_request.accepted',
  'member_invitation.created',
  'member.verified',
];
interface Params {
  ok: true;
  access_token: string;
  scope: string;
  user_id: string;
  team_id: string;
  enterprise_id: string;
  team_name: string;
  incoming_webhook: {
    channel: string;
    channel_id: string;
    configuration_url: string;
    url: string;
  };
}
const init = (app: express.Application) => {
  passport.use(
    new SlackStrategy(
      {
        name: 'webhook',
        clientID: SLACK_CLIENT_ID,
        clientSecret: SLACK_CLIENT_SECRET,
        scope: ['incoming-webhook', 'chat:write:bot'],
        skipUserProfile: true,
        passReqToCallback: true,
        callbackURL: '/api/slack/webhook/auth/callback',
      },
      async (req: express.Request, accessToken: string, refreshToken: string, params: Params, profile, done) => {
        try {
          const state = verifyOAuthState(req.query.state);
          if (!state) {
            return done(new Error('Invalid or expired OAuth state'), false);
          }
          const { networkId, memberId, spaceIds } = state;
          if (!params?.incoming_webhook?.channel_id || !params?.access_token) {
            // Slack finished the flow without granting a channel webhook; send the user to the failure page instead of a 500.
            logger.warn(`Slack OAuth returned no incoming webhook networkId=${networkId} teamId=${params?.team_id}`);
            return done(null, false);
          }
          // The token and webhook URL are stored encrypted; the welcome message uses the plain token.
          const accessToken = params?.access_token;
          const webhook: IncomingWebhookType = await IncomingWebhookModel.create(
            encryptConnectionSecrets({
              channel: params?.incoming_webhook?.channel,
              channelId: params?.incoming_webhook?.channel_id,
              url: params?.incoming_webhook?.url,
              configUrl: params?.incoming_webhook?.configuration_url,
              scope: params?.scope,
              accessToken: params?.access_token,
              userId: params?.user_id,
              teamId: params?.team_id,
              teamName: params?.team_name,
              memberId,
              networkId,
              spaceIds: spaceIds?.split(',') || [],
              events: DEFAULT_EVENTS,
            }),
          );
          try {
            const globalClient = new GlobalClient({
              clientId: CLIENT_ID,
              clientSecret: CLIENT_SECRET,
              graphqlUrl: GRAPHQL_URL,
            });

            const tribeClient = await globalClient.getTribeClient({
              networkId,
            });
            const network = await tribeClient.network.get('all');
            const options: any = { username: network.name, channel: webhook.channelId };
            if (network?.favicon) {
              const image = (network?.favicon as Types.Image)?.urls?.thumb || (network?.favicon as Types.Image)?.url;
              options.image = image;
            }
            await new SlackService(accessToken).sendWelcomeMessage(options);
          } catch (err) {
            // The connection is saved; a failed welcome message (Bettermode 429, Slack error) must not turn the install into a 500.
            logger.error(err);
          }
          done(null, webhook);
        } catch (err) {
          logger.error('An error occured during the SlackStrategy handling');
          logger.error(err);
          done(err, {});
        }
      },
    ),
  );
  app.use(passport.initialize());
};

export default {
  init,
};
