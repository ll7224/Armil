import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearSystemProxyCache,
  parseMacScutilProxy,
  withSystemProxyEnv,
} from '../src/task-center/system-proxy.js';
import { parseAgyUsageError } from '../src/task-center/session-model.js';
import { CockpitEngineStatusSchema } from '../src/task-center/api-contract.js';

const SAMPLE_SCUTIL_OUTPUT = `<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : 192.168.0.0/16
    2 : 10.0.0.0/8
    3 : 172.16.0.0/12
    4 : localhost
    5 : *.local
    6 : *.crashlytics.com
    7 : <local>
    8 : 192.168.31.1
  }
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
  ProxyAutoConfigEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 7897
  SOCKSProxy : 127.0.0.1
}`;

test('parseMacScutilProxy extracts HTTP/HTTPS/SOCKS proxies and normalizes ExceptionsList into NO_PROXY', () => {
  const parsed = parseMacScutilProxy(SAMPLE_SCUTIL_OUTPUT);
  assert.ok(parsed);
  assert.equal(parsed.httpProxy, 'http://127.0.0.1:7897');
  assert.equal(parsed.httpsProxy, 'http://127.0.0.1:7897');
  assert.equal(parsed.allProxy, 'socks5://127.0.0.1:7897');
  assert.ok(parsed.noProxy.includes('localhost'));
  assert.ok(parsed.noProxy.includes('127.0.0.1'));
  assert.ok(parsed.noProxy.includes('::1'));
  assert.ok(parsed.noProxy.includes('.local'));
  assert.ok(parsed.noProxy.includes('.crashlytics.com'));
  assert.ok(parsed.noProxy.includes('192.168.0.0/16'));
  assert.equal(parsed.noProxy.includes('<local>'), false);

  // HTTP-only mirrors to HTTPS; disabled returns undefined
  const httpOnly = parseMacScutilProxy(`<dictionary> {
    HTTPEnable : 1
    HTTPPort : 8080
    HTTPProxy : ::1
    HTTPSEnable : 0
  }`);
  assert.equal(httpOnly?.httpProxy, 'http://[::1]:8080');
  assert.equal(httpOnly?.httpsProxy, 'http://[::1]:8080');
  assert.equal(httpOnly?.allProxy, undefined);

  const disabled = parseMacScutilProxy(`<dictionary> {
    HTTPEnable : 0
    HTTPPort : 7897
    HTTPProxy : 127.0.0.1
    HTTPSEnable : 0
    SOCKSEnable : 0
  }`);
  assert.equal(disabled, undefined);
});

test('withSystemProxyEnv injects macOS system proxy when absent, respects explicit caller config and opt-out', () => {
  clearSystemProxyCache();
  const baseEnv = { PATH: '/usr/bin', HOME: '/Users/test' };

  // LaunchAgent-like env (no proxy vars) -> injects system proxy + safe NO_PROXY
  const injected = withSystemProxyEnv(baseEnv, {
    platform: 'darwin',
    readScutil: () => SAMPLE_SCUTIL_OUTPUT,
  });
  assert.equal(injected.HTTP_PROXY, 'http://127.0.0.1:7897');
  assert.equal(injected.http_proxy, 'http://127.0.0.1:7897');
  assert.equal(injected.HTTPS_PROXY, 'http://127.0.0.1:7897');
  assert.equal(injected.https_proxy, 'http://127.0.0.1:7897');
  assert.equal(injected.ALL_PROXY, 'socks5://127.0.0.1:7897');
  assert.equal(injected.all_proxy, 'socks5://127.0.0.1:7897');
  assert.ok(injected.NO_PROXY?.includes('127.0.0.1'));
  assert.equal(injected.NO_PROXY, injected.no_proxy);

  // Caller explicitly clears HTTP_PROXY="" -> must NOT overwrite!
  const explicitCleared = withSystemProxyEnv({ ...baseEnv, HTTP_PROXY: '' }, {
    platform: 'darwin',
    readScutil: () => SAMPLE_SCUTIL_OUTPUT,
  });
  assert.equal(explicitCleared.HTTP_PROXY, '');
  assert.equal(explicitCleared.HTTPS_PROXY, undefined);

  // Caller explicitly configures custom proxy -> must NOT overwrite!
  const explicitCustom = withSystemProxyEnv({ ...baseEnv, HTTPS_PROXY: 'http://127.0.0.1:9999' }, {
    platform: 'darwin',
    readScutil: () => SAMPLE_SCUTIL_OUTPUT,
  });
  assert.equal(explicitCustom.HTTPS_PROXY, 'http://127.0.0.1:9999');
  assert.equal(explicitCustom.HTTP_PROXY, undefined);

  // Explicit opt-out env var skips injection
  const disabled = withSystemProxyEnv({ ...baseEnv, AGENT_OS_DISABLE_SYSTEM_PROXY: '1' }, {
    platform: 'darwin',
    readScutil: () => SAMPLE_SCUTIL_OUTPUT,
  });
  assert.equal(disabled.HTTPS_PROXY, undefined);

  // Non-darwin skips scutil
  const linux = withSystemProxyEnv(baseEnv, {
    platform: 'linux',
    readScutil: () => { throw new Error('must not call scutil on linux'); },
  });
  assert.equal(linux.HTTPS_PROXY, undefined);
});

test('parseAgyUsageError extracts clear eligibility / auth errors and CockpitEngineStatusSchema preserves quotaError', () => {
  const geoRaw = JSON.stringify({
    conversation_id: '',
    status: 'ERROR',
    response: '',
    error: 'Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.',
  });
  assert.equal(parseAgyUsageError(geoRaw), '当前账号所在地区暂不支持 Antigravity 额度查询');

  const authRaw = JSON.stringify({ status: 'ERROR', error: 'authentication failed or timed out' });
  assert.equal(parseAgyUsageError(authRaw), '账号认证已失效，请重新登录');

  const okRaw = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } });
  assert.equal(parseAgyUsageError(okRaw), undefined);

  const parsedStatus = CockpitEngineStatusSchema.parse({
    engine: 'agy',
    version: '1.5.26',
    routeKind: 'official',
    routeLabel: 'Google AI Ultra',
    accountLabel: 'q***@gmail.com',
    quotaState: 'unavailable',
    quotaError: '当前账号所在地区暂不支持 Antigravity 额度查询',
    modelCount: 8,
  });
  assert.equal(parsedStatus.quotaError, '当前账号所在地区暂不支持 Antigravity 额度查询');
});
