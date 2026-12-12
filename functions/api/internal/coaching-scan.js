import { database } from '../../_lib/cloud-platform.js';
import { scanCoaching } from '../../_lib/discord-coaching.js';
import { scanLoadouts } from '../../_lib/discord-loadouts.js';
import { DISCORD_COMMAND_RELEASE, DISCORD_GLOBAL_COMMANDS } from '../../_lib/discord-commands.js';
import { discordBotRequest, upsertDiscordGlobalCommands } from '../../_lib/discord-api.js';
import { timingSafeTokenEqual } from '../../_lib/auth.js';
import { prepareLoadoutEmojis } from '../../_lib/loadout-emojis.js';
import { maintainEaConnections } from '../../_lib/ea-renewal.js';
import { discordRecovery } from '../../_lib/discord-recovery.js';

export async function onRequestPost(context){
  const supplied=context.request.headers.get('x-fhq-coaching-scanner')||'';
  const expected=context.env.COACHING_SCANNER_SECRET||'';
  if(!/^[a-f0-9]{64}$/.test(expected)||!/^[a-f0-9]{64}$/.test(supplied))return new Response('Not found',{status:404});
  if(!await timingSafeTokenEqual(supplied,expected))return new Response('Not found',{status:404});
  const db=database(context.env);
  // Renew one due connection per tick, including when no screenshots are queued.
  // This maintenance never collects, imports, or publishes league data.
  let eaMaintenance;
  try{eaMaintenance=await maintainEaConnections(context.env,db);}
  catch{eaMaintenance={status:'deferred'};console.warn(JSON.stringify({event:'ea-maintenance-unavailable'}));}
  // Publish new/changed command definitions without requiring a
  // commissioner to resave unrelated routing or delete any other command.
  const cache=context.env.LEAGUE_CONFIG||context.env.COMPANION_EXPORT_META,key=`platform:discord:coaching-commands:${DISCORD_COMMAND_RELEASE}`;
  let commandsRegistered=false;
  let messageContentAvailable=null;
  let metadataRecovery=null;
  // Optional application metadata must not abort durable screenshot work when
  // another request owns the Discord pacing slot. Cache capability checks.
  try{
    if(context.env.DISCORD_BOT_TOKEN&&context.env.DISCORD_CLIENT_ID&&cache){
      commandsRegistered=await cache.get(key)==='registered';
      if(!commandsRegistered){
        await upsertDiscordGlobalCommands(context.env,DISCORD_GLOBAL_COMMANDS.filter(command=>['coach','rush','pass','loadout'].includes(command.name)));
        await cache.put(key,'registered');commandsRegistered=true;
      }
    }
    if(commandsRegistered){
      const capabilityKey=`platform:discord:message-content:${context.env.DISCORD_CLIENT_ID}`;
      const cached=await cache.get(capabilityKey);
      if(cached==='enabled'||cached==='disabled')messageContentAvailable=cached==='enabled';
      else{
        const application=await discordBotRequest(context.env,'/applications/@me',{rateLimitRetries:0});
        messageContentAvailable=Boolean(Number(application.flags)&((1<<18)|(1<<19)));
        await cache.put(capabilityKey,messageContentAvailable?'enabled':'disabled',{expirationTtl:300});
      }
    }
  }catch(error){
    metadataRecovery=discordRecovery(error,{stage:'request'});
    console.warn(JSON.stringify({event:'scanner-metadata-deferred',code:metadataRecovery.code}));
  }
  // Idempotent app-owned assets; provisioning never holds up a screenshot.
  if(context.env.LOADOUT_CUSTOM_EMOJI_ENABLED==='true')try{await prepareLoadoutEmojis(context.env);}
  catch{console.warn(JSON.stringify({event:'loadout-emoji-provision-retry'}));}
  // Both scanners use the same application/permission routes and pacing bucket.
  const archetypes=await scanCoaching(context.env,db);
  const loadouts=await scanLoadouts(context.env,db);
  return Response.json({ok:archetypes.ok&&loadouts.ok,idle:Boolean(archetypes.idle&&loadouts.idle),
    processed:Boolean(archetypes.processed||loadouts.processed),archetypes,loadouts,commandsRegistered,
    imageReaderAvailable:Boolean(context.env.AI?.run),messageContentAvailable,metadataRecovery,eaMaintenance},{headers:{'cache-control':'no-store'}});
}
