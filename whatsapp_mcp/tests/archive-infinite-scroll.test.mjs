import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source=fs.readFileSync(new URL('../archive-ui/app.js',import.meta.url),'utf8');
function functionSource(name,next) {
  const start=source.indexOf('function '+name+'(');
  const end=source.indexOf('function '+next+'(',start+1);
  assert.ok(start>=0&&end>start,'Source helper unavailable: '+name);
  return source.slice(start,end).trim();
}
const nearEdge=vm.runInNewContext('('+functionSource('nearEdge','maybeLoadMoreChats')+')');

test('infinite scroll loads when close to the correct edge and not when elsewhere',()=>{
  const scroller={scrollTop:400,scrollHeight:2000,clientHeight:500};
  assert.equal(nearEdge(scroller,'top'),false);
  assert.equal(nearEdge(scroller,'bottom'),false);
  scroller.scrollTop=200;
  assert.equal(nearEdge(scroller,'top'),true);
  assert.equal(nearEdge(scroller,'bottom'),false);
  scroller.scrollTop=1330;
  assert.equal(nearEdge(scroller,'top'),false);
  assert.equal(nearEdge(scroller,'bottom'),true);
  assert.equal(nearEdge({scrollTop:0,scrollHeight:100,clientHeight:0},'top'),false);
});

test('all three archive scrollers are wired to paginated automatic loading',()=>{
  for(const [id,handler] of [['chat-list','maybeLoadMoreChats'],
    ['messages-view','maybeLoadMoreMessages'],['search-view','maybeLoadMoreSearch']]){
    assert.ok(source.includes("$('"+id+"').addEventListener('scroll',"+handler),
      id+' missing infinite scroll listener');
  }
  assert.ok(source.includes('state.chatLoading || !state.chatCursor'));
  assert.ok(source.includes('state.messageLoading || !state.messageCursor'));
  assert.ok(source.includes('state.searchLoading || !state.searchCursor'));
  assert.ok(source.includes("container.prepend(fragment)"),
    'Old messages must be inserted incrementally, not rebuilt on every scroll');
});
