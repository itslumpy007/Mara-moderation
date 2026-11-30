import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore } from '../src/store.js';
import { createTikTokLivePoller, tiktokPollInterval } from '../src/tiktok-polling.js';

const env = {
  EULER_API_KEY:'euler_fake_key', TIKTOK_LIVE_ENABLED:'true',
  TIKTOK_LIVE_CHANNEL_ID:'123456789012345678', TIKTOK_LIVE_CREATORS:'alpha,beta,unconfigured'
};
const endpoint = 'https://api.eulerstream.com';
const alerts = [
  { id:11, alert_creator_username:'Alpha', enabled:true },
  { id:12, alert_creator_username:'beta', enabled:true },
  { id:13, alert_creator_username:'unconfigured', enabled:false },
  { id:14, alert_creator_username:'unwatched', enabled:true }
];
const reply = (body,status=200,headers={}) => new Response(JSON.stringify(body),{status,headers});

test('Euler polling uses configured account alerts and queues each new livestream once',async t=>{
  const store=createStore(':memory:');
  t.after(()=>store.close());
  let time=Date.now(), alphaState='LIVE', alphaRoom='7891234567891234567';
  const requests=[];
  const poll=createTikTokLivePoller({store,env,now:()=>time,fetchImpl:async(url,options)=>{
    assert.equal(options.headers['x-api-key'],env.EULER_API_KEY);
    assert.equal(options.redirect,'error');
    requests.push(url);
    switch(url){
      case endpoint+'/accounts/me':return reply({account:{id:2,webhook_secret:'private'}});
      case endpoint+'/accounts/2/alerts/list?page=0':return reply({alerts,hasMore:false});
      case endpoint+'/accounts/2/alerts/11/retrieve':return reply({
        alert:alerts[0],creator:{state_label:alphaState,room_id:alphaRoom}
      });
      case endpoint+'/accounts/2/alerts/12/retrieve':return reply({
        alert:alerts[1],creator:{state_label:'NOT_LIVE',room_id:'555'}
      });
      default:throw Error('Unexpected Euler URL');
    }
  }});
  await Promise.all([poll(),poll()]);
  assert.equal(requests.length,4);
  assert.equal(store.queueSize(),1);
  const job=store.pending()[0];
  assert.equal(job.channel,env.TIKTOK_LIVE_CHANNEL_ID);
  assert.match(JSON.parse(job.payload).content,/tiktok\.com\/@alpha\/live/);
  assert.deepEqual(store.get('health:tiktok-poll'),{checkedAt:time,results:[
    {creator:'alpha',state:'live'},{creator:'beta',state:'offline'},{creator:'unconfigured',state:'missing'}
  ]});
  store.completeTikTokLiveDelivery(job.id,'alpha',job.channel,'sent-message');
  time+=tiktokPollInterval;
  await poll();
  assert.equal(store.queueSize(),0);
  assert.equal(requests.filter(url=>url.includes('/alerts/list')).length,1);
  alphaState='Offline';
  await poll();
  assert.equal(store.tiktokLiveMessage('alpha').message,'sent-message');
  assert.equal(store.queueSize(),0);
  alphaState='LIVE_PUSH_ALERT_CREATOR_STATE_LIVE';
  alphaRoom='7891234567891234568';
  const newChannel='123456789012345679';
  store.set('tiktok-live:settings',{enabled:true,channelId:newChannel,creators:['alpha']});
  await poll();
  assert.equal(store.pending()[0].channel,newChannel);
  assert.equal(store.queueSize(),1);
});

test('Euler polling backs off for rate limits, then reports invalid credentials without queueing',async t=>{
  const store=createStore(':memory:');
  t.after(()=>store.close());
  let time=Date.now(), requests=0;
  const poll=createTikTokLivePoller({store,env,now:()=>time,fetchImpl:async()=>{
    requests++;
    return requests===1?reply({},429,{'Retry-After':'900'}):reply({},401);
  }});
  await poll();
  assert.match(store.get('health:tiktok-poll').message,/rate limited/);
  time+=tiktokPollInterval;
  await poll();
  assert.equal(requests,1);
  time+=900000;
  await poll();
  assert.match(store.get('health:tiktok-poll').message,/rejected the API key/);
  assert.equal(store.queueSize(),0);
  assert.equal(requests,2);
});
