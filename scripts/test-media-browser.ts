import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout } from 'node:timers/promises'

// Optional Chromium QA for the isolated session-access test. Uses the built PWA
// and real recordings without adding a browser automation dependency.
export async function openMediaBrowser(executable: string, base: string) {
  const profile = await mkdtemp(path.join(tmpdir(), 'scisense-replay-browser-'))
  const browserProcess = spawn(executable, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'
  ], { stdio: 'ignore', windowsHide: true })
  let socket: WebSocket | undefined
  const close = async () => {
    socket?.close()
    browserProcess.kill()
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined)
  }

  try {
    let endpoint = ''
    for (let attempt = 0; attempt < 100; attempt++) {
      const port = await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')
      if (port) { endpoint = `http://127.0.0.1:${port.split('\n')[0].trim()}`; break }
      await setTimeout(100)
    }
    assert.ok(endpoint, 'Browser debugging endpoint did not start.')
    const targets = await (await fetch(`${endpoint}/json/list`)).json() as { type: string; webSocketDebuggerUrl: string }[]
    const target = targets.find(item => item.type === 'page')
    assert.ok(target, 'Browser test page is missing.')
    const connection = new WebSocket(target.webSocketDebuggerUrl)
    socket = connection
    await new Promise<void>((resolve, reject) => {
      connection.addEventListener('open', () => resolve(), { once: true })
      connection.addEventListener('error', reject, { once: true })
    })
    let messageId = 0
    let completionRequests = 0
    let assessmentRequests = 0
    const send = (method: string, params: object = {}) => new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = ++messageId
      const receive = (event: MessageEvent) => {
        const message = JSON.parse(String(event.data))
        if (message.id !== id) return
        clearTimeout(timeout)
        connection.removeEventListener('message', receive)
        if (message.error) reject(new Error(JSON.stringify(message.error)))
        else resolve(message.result)
      }
      const timeout = globalThis.setTimeout(() => {
        connection.removeEventListener('message', receive)
        reject(new Error(`Browser command timed out: ${method}`))
      }, 15000)
      connection.addEventListener('message', receive)
      connection.send(JSON.stringify({ id, method, params }))
    })
    connection.addEventListener('message', event => {
      const message = JSON.parse(String(event.data))
      const request = message.method === 'Network.requestWillBeSent' && message.params.request
      if (request?.method !== 'POST') return
      if (/\/api\/student\/parts\/.+\/complete$/.test(request.url)) completionRequests++
      if (/\/api\/student\/assessments\/.+\/submit$/.test(request.url)) assessmentRequests++
    })
    await send('Network.enable')
    await send('Page.enable')
    const evaluate = async (expression: string) => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true })
      assert.ok(!result.exceptionDetails, JSON.stringify(result.exceptionDetails))
      return (result.result as { value: unknown }).value
    }
    const until = async (expression: string) => {
      for (let attempt = 0; attempt < 150; attempt++) {
        if (await evaluate(expression)) return
        await setTimeout(100)
      }
      throw new Error(`Browser condition timed out: ${expression}`)
    }
    const click = (label: string) => evaluate(`Array.from(document.querySelectorAll('button,a')).find(el => el.textContent.trim() === ${JSON.stringify(label)}).click()`)

    const verifyPlayback = async (cookie: string, mode: 'B' | 'C', review: boolean) => {
      const mobile = !review
      const size = mobile ? { width: 360, height: 800 } : { width: 1280, height: 900 }
      await send('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 1, mobile })
      await send('Emulation.setTouchEmulationEnabled', { enabled: mobile })
      await send('Network.setCookie', { name: 'agham_session', value: cookie.split('=')[1], url: base, httpOnly: true })
      await send('Page.navigate', { url: `${base}/student` })
      await until(`document.querySelector('a[href="/session/1"]') !== null`)
      if (review) assert.match(String(await evaluate(`document.querySelector('a[href="/session/1"]').innerText`)), /Review session/)
      await evaluate(`document.querySelector('a[href="/session/1"]').click()`)
      await until('document.querySelector("audio,video")?.readyState >= 1')
      await until('navigator.serviceWorker.controller !== null').catch(async error => {
        const state = await evaluate(`navigator.serviceWorker.getRegistrations().then(regs => regs.map(reg => ({ active: reg.active?.state, installing: reg.installing?.state, waiting: reg.waiting?.state })))`)
        throw new Error(`${error.message}; worker registrations: ${JSON.stringify(state)}`)
      })
      if (mode === 'B' && !review) {
        await click('Next')
        await until('document.querySelector("audio")?.readyState >= 1 && document.querySelector("article h2")?.textContent === "Listen again"')
      }
      const beforeRequests = completionRequests
      const beforeAssessments = assessmentRequests
      assert.equal(await evaluate('document.querySelector("audio,video").controls'), true)
      assert.equal(await evaluate(`document.documentElement.scrollWidth <= ${size.width}`), true)
      assert.equal(await evaluate(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim()==='Replay').getBoundingClientRect().height >= 44`), true)
      if (mode === 'C') {
        await until('document.querySelector("track")?.readyState === 2')
        assert.equal(await evaluate('document.querySelector("video").textTracks[0].cues[0].text'), 'Test media')
        assert.equal(await evaluate('document.querySelector("video").textTracks[0].mode'), 'showing')
        assert.equal(await evaluate('document.querySelector("video").playsInline'), true)
      }
      await evaluate('document.querySelector("audio,video").play()')
      await until('document.querySelector("audio,video").currentTime > 0.15')
      await evaluate('document.querySelector("audio,video").pause()')
      assert.equal(await evaluate('document.querySelector("audio,video").paused'), true)
      await evaluate('document.querySelector("audio,video").currentTime = 1')
      await until('!document.querySelector("audio,video").seeking')
      if (mode === 'B') {
        await click('Rewind 10s')
        await until('document.querySelector("audio").currentTime === 0')
      }
      await evaluate('document.querySelector("audio,video").play()')
      await until('document.querySelector("audio,video").ended')
      await until('document.body.innerText.includes("Playback finished. Replay this part anytime.")')
      for (let replay = 0; replay < 2; replay++) {
        await click('Replay')
        await until('!document.querySelector("audio,video").paused')
        await until('document.querySelector("audio,video").ended')
      }
      assert.equal(completionRequests - beforeRequests, review ? 0 : 1)
      assert.equal(assessmentRequests, beforeAssessments)
      if (review) {
        assert.equal(await evaluate('document.body.innerText.includes("Session assessment completed") && !document.body.innerText.includes("Start assessment")'), true)
        if (mode === 'B') {
          await click('Next')
          await until('document.querySelector("audio")?.readyState >= 1')
          await click('Previous')
          await until('document.querySelector("audio")?.readyState >= 1')
        }
      }
      const privateCached = await evaluate(`(async () => {
        for (const key of await caches.keys()) {
          const requests = await (await caches.open(key)).keys()
          if (requests.some(request => /\\/(api|media)\\//.test(new URL(request.url).pathname))) return true
        }
        return false
      })()`)
      assert.equal(privateCached, false)
      console.log(`Mode ${mode} ${review ? 'desktop review' : '360px touch layout'}: actual playback, pause/resume, seek, replay and PWA service worker passed.`)
    }
    return { verifyPlayback, close }
  } catch (error) {
    await close()
    throw error
  }
}
