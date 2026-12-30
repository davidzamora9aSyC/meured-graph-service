const { test } = require('node:test');
const assert = require('node:assert/strict');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../dist/app.module');

test(
  'Directorio, permisos y ciclo de invitaciones entre dos servicios',
  { skip: process.env.MEURED_TEST_DATABASE !== 'isolated' },
  async (t) => {
    process.env.INTERNAL_API_KEY = 'isolated-test';
    const graphUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = graphUrl.replace('schema=meured_graph', 'schema=meured');
    const identity = await require('node:module')
      .createRequire(require.resolve('../../meured-service/package.json'))('@nestjs/core')
      .NestFactory.create(require('../../meured-service/dist/app.module').AppModule, { logger: ['error'] });
    identity.setGlobalPrefix('meuredms');
    await identity.listen(0, '127.0.0.1');
    t.after(() => identity.close());
    process.env.MEURED_SERVICE_URL = await identity.getUrl();
    process.env.DATABASE_URL = graphUrl;
    const graph = await NestFactory.create(AppModule, { logger: ['error'] });
    graph.setGlobalPrefix('meuredgraphms');
    await graph.listen(0, '127.0.0.1');
    t.after(() => graph.close());
    const base = await graph.getUrl();
    async function call(actor, path, method = 'GET', status = method === 'POST' ? 201 : 200, body) {
      const url = path.startsWith('/meuredms') ? process.env.MEURED_SERVICE_URL + path : base + '/meuredgraphms' + path;
      const response = await fetch(url, {
        method,
        body: JSON.stringify(body),
        headers: {
          'x-auth-user-id': actor,
          'x-active-product': 'MEURED',
          'x-active-product-role': 'DOCTOR',
          'content-type': 'application/json',
        },
      });
      const result = await response.json();
      assert.equal(response.status, status, path + ' ' + JSON.stringify(result).slice(0, 160));
      return result;
    }
    const send = (actor, target, status) => call(actor, '/friends/requests/' + target, 'POST', status);
    const settings = (data) => call('b', '/meuredms/settings/me', 'POST', 201, data);
    const find = async () => (await call('a', '/friends/discover?q=medica')).items.map((row) => row.authUserId);
    const count = async (actor) => (await call(actor, '/friends/notifications/unread')).count;
    await call('', '/friends/me', 'GET', 401);
    await call('a', '/meuredms/internal/profiles/b/permissions', 'GET', 401);
    for (const actor of ['a', 'b'])
      await call(actor, '/meuredms/profiles/me', 'POST', 201, { kind: 'DOCTOR', displayName: 'Médica ' + actor });
    await send('a', 'a', 400);
    await send('a', 'missing', 403);
    await settings({ privacyLevel: 'PRIVATE' });
    assert.deepEqual(await find(), []);
    await send('a', 'b', 403);
    await settings({ privacyLevel: 'MEMBERS_ONLY', allowFriendRequests: false, allowFollowers: false });
    await send('a', 'b', 403);
    await call('a', '/follows/b', 'POST', 403);
    assert.deepEqual(await find(), []);
    await settings({ allowFriendRequests: true, allowFollowers: true });
    assert.deepEqual(await find(), ['b']);
    const [first, second] = await Promise.all([send('a', 'b'), send('a', 'b')]);
    assert.equal(first.request.id, second.request.id);
    await send('b', 'a', 409);
    const id = first.request.id;
    assert.deepEqual(await find(), []);
    assert.equal((await call('a', '/friends/requests/me')).outgoing.length, 1);
    assert.equal((await call('b', '/friends/requests/me')).incoming.length, 1);
    assert.equal(await count('b'), 1);
    await call('a', '/friends/notifications/' + id + '/read', 'POST');
    assert.equal(await count('b'), 1);
    await call('b', '/friends/notifications/all/read', 'POST');
    assert.equal(await count('b'), 0);
    await send('a', id + '/accept', 404);
    await call('b', '/friends/requests/' + id, 'DELETE', 404);
    await send('b', id + '/accept');
    await send('b', id + '/reject', 409);
    assert.equal(await count('a'), 1);
    assert.equal((await call('a', '/friends/notifications/me'))[0].status, 'ACCEPTED');
    assert.equal((await call('b', '/friends/me'))[0].otherAuthUserId, 'a');
    await call('b', '/friends/a', 'DELETE');
    assert.equal(await count('a'), 0);
    const { request } = await send('a', 'b');
    await call('a', '/friends/requests/' + request.id, 'DELETE');
    const next = await send('a', 'b');
    await send('b', next.request.id + '/reject');
    assert.equal(await count('b'), 0);
    const race = await send('a', 'b');
    const outcomes = await Promise.all(
      ['accept', 'reject'].map(async (action) => {
        const response = await fetch(base + '/meuredgraphms/friends/requests/' + race.request.id + '/' + action, {
          method: 'POST',
          headers: { 'x-auth-user-id': 'b', 'x-active-product': 'MEURED', 'x-active-product-role': 'DOCTOR' },
        });
        return response.status;
      }),
    );
    assert.deepEqual(outcomes.sort(), [201, 409]);
    await call('a', '/follows/b', 'POST');
    await call('b', '/blocks/a', 'POST');
    assert.deepEqual(await call('a', '/friends/me'), []);
    assert.deepEqual(await call('a', '/follows/me/following'), []);
    assert.deepEqual(await find(), []);
    await send('a', 'b', 403);
    await call('a', '/follows/b', 'POST', 403);
    assert.equal(await count('a'), 0);
  },
);
