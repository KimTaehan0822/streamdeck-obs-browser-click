import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { backupFiles, settingsKeeper } from '../dist/runtime/settings-backup.js'

/** A fake app holding `stored`, and a keeper with its files in a temp folder. */
function setup(stored, files = filesIn()) {
	const t = { files, applied: [], written: [], errors: [], stored, waits: 0 }
	t.keeper = settingsKeeper({
		files,
		get: async () => t.stored,
		set: async (s) => void t.written.push(s),
		apply: (s) => void t.applied.push(s),
		wait: async () => void (await t.onWait?.(++t.waits)),
		error: (m) => void t.errors.push(m),
	})
	return t
}
function filesIn() {
	const dir = mkdtempSync(join(tmpdir(), 'sd-backup-'))
	return [join(dir, 'a', 'settings-backup.json'), join(dir, 'b', 'settings-backup.json')]
}
const put = (file, text) => {
	mkdirSync(dirname(file), { recursive: true })
	writeFileSync(file, text)
}
const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
const SAVED = { host: '127.0.0.1', password: 'pw', meterDesign: 'vu' }

test('settings from the app are applied as they are and saved in both files', async () => {
	const t = setup(SAVED)
	await t.keeper.start()
	assert.deepEqual(t.applied, [SAVED])
	assert.deepEqual(t.written, [], 'nothing to write back')
	for (const f of t.files) assert.deepEqual(read(f), SAVED)
})

test('an app that lost the settings gets them back from the backup', async () => {
	for (const lost of [{}, undefined, null]) {
		const t = setup(lost)
		for (const f of t.files) put(f, JSON.stringify(SAVED))
		await t.keeper.start()
		assert.deepEqual(t.applied, [SAVED])
		assert.deepEqual(t.written, [SAVED])
		assert.deepEqual(read(t.files[0]), SAVED)
	}
})

test('blank values the app hands over never replace saved ones', async () => {
	const t = setup({ password: '', host: null, meterDesign: 'big' })
	put(t.files[0], JSON.stringify(SAVED))
	await t.keeper.start()
	assert.deepEqual(t.applied, [{ ...SAVED, meterDesign: 'big' }])
	assert.equal(read(t.files[0]).password, 'pw')
})

test('a field cleared on the settings screen stays cleared, also after a restart', async () => {
	const t = setup(SAVED)
	await t.keeper.start()
	assert.equal(t.keeper.fromScreen({ ...SAVED, password: '' }).password, '')
	const again = setup({}, t.files)
	await again.keeper.start()
	assert.equal(again.applied[0].password, '')
})

test('the settings screen may send only the changed field; the rest is kept', async () => {
	const t = setup({})
	put(t.files[0], JSON.stringify(SAVED))
	await t.keeper.start()
	assert.deepEqual(t.keeper.fromScreen({ meterDesign: 'big' }), { ...SAVED, meterDesign: 'big' })
	assert.deepEqual(t.written.at(-1), { ...SAVED, meterDesign: 'big' })
})

test('a broken or missing first file: the second one is used and the first repaired', async () => {
	for (const broken of ['{broken', '', undefined]) {
		const t = setup({})
		if (broken !== undefined) put(t.files[0], broken)
		put(t.files[1], JSON.stringify(SAVED))
		await t.keeper.start()
		assert.deepEqual(t.applied, [SAVED])
		assert.deepEqual(read(t.files[0]), SAVED)
	}
})

test('files that cannot be read at first are tried again, and the failure is logged', async () => {
	const t = setup({})
	for (const f of t.files) mkdirSync(f, { recursive: true }) // reading a folder fails (EISDIR)
	t.onWait = (n) => {
		if (n !== 2) return
		for (const f of t.files) {
			rmSync(f, { recursive: true })
			put(f, JSON.stringify(SAVED))
		}
	}
	await t.keeper.start()
	assert.deepEqual(t.applied.at(-1), SAVED)
	assert.deepEqual(t.written, [SAVED])
	assert.ok(t.errors.some((m) => m.includes('not read')))
	assert.ok(!t.errors.join().includes('pw'), 'no password in the log')
})

test('a partial answer from the app never overwrites a backup that could not be read', async () => {
	const t = setup({ meterDesign: 'big' })
	mkdirSync(t.files[0], { recursive: true })
	put(t.files[1], '{broken')
	t.onWait = (n) => {
		if (n !== 1) return
		assert.equal(readFileSync(t.files[1], 'utf8'), '{broken')
		rmSync(t.files[0], { recursive: true })
		put(t.files[0], JSON.stringify(SAVED))
	}
	await t.keeper.start()
	assert.deepEqual(t.applied.at(-1), { ...SAVED, meterDesign: 'big' })
})

test('a first install: no files, nothing in the app; it gives up quietly and writes nothing', async () => {
	const t = setup({})
	await t.keeper.start()
	assert.deepEqual(t.applied.at(-1), {})
	assert.deepEqual(t.errors, [])
	assert.ok(!existsSync(t.files[0]))
})

test('a change made on the settings screen while start() is still retrying wins', async () => {
	const t = setup({})
	t.onWait = (n) => void (n === 1 && t.keeper.fromScreen({ host: 'new' }))
	await t.keeper.start()
	assert.equal(t.applied.filter((s) => s.host === undefined).length, 1, 'only the first, empty answer')
	assert.equal(read(t.files[0]).host, 'new')
})

test('each plugin keeps its own files, in two places', () => {
	const [a, b] = backupFiles('com.example.one')
	assert.notEqual(a, b)
	for (const f of [a, b]) assert.ok(f.includes('com.example.one') && f.endsWith('settings-backup.json'))
	assert.notEqual(a, backupFiles('com.example.two')[0])
})
