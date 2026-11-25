import test from 'node:test';
import assert from 'node:assert/strict';
import { isUsageLimit, latestTurnHasLimit } from '../server/text.js';
test('recognizes provider limits without hiding unrelated errors',()=>{
 for(const text of ["You've hit your usage limit. Try again later.","You've hit your session limit · resets 3:50pm (Europe/Istanbul)","You've hit your limit · resets 5pm",'API Error: 429 Too many requests','Credit balance is too low','You have exhausted your daily quota on this model.']) assert(isUsageLimit(text));
 for(const text of ['Permission denied','Process exited with code 1','We should add a rate limit','Context window exceeded']) assert(!isUsageLimit(text));
});
test('old limit evidence applies only to the latest user turn',()=>{
 const events=[{kind:'user',text:'hello'},{kind:'text',text:"You've hit your usage limit."},{kind:'result',ok:false}];
 assert(latestTurnHasLimit(events));
 assert(!latestTurnHasLimit([...events,{kind:'user',text:'retry'},{kind:'error',message:'Permission denied'}]));
});
