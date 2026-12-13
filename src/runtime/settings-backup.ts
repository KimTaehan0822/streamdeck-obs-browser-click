// The plugin's own copy of its global settings. Since a Windows update (build 26300, 2026-12-09) the Stream Deck app
// often cannot read back its encrypted plugin settings after a restart (CredRead error 1168) and hands over nothing.
// The copies live outside the plugin folder (a reinstall replaces that), unencrypted, any password included.
// This file is the same in every plugin repo (OBS, TotalMix, TOPPING, Browser Click).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

type Settings = Record<string, unknown>
const isSettings = (s: unknown): s is Settings => typeof s === 'object' && s !== null && !Array.isArray(s)
const isBlank = (v: unknown) => v === undefined || v === null || v === ''

/** Two copies in two folders, so one broken or unreadable file loses nothing. */
export const backupFiles = (uuid: string): string[] =>
	[process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')].map((dir) =>
		join(dir, uuid, 'settings-backup.json'),
	)

const RETRY_MS = [500, 2000, 5000, 15000]

export interface KeeperDeps {
	files: string[]
	get: () => Promise<unknown>
	set: (settings: Settings) => Promise<void>
	apply: (settings: Settings) => void
	wait?: (ms: number) => Promise<void>
	error?: (message: string) => void
}

export function settingsKeeper({ files, get, set, apply, wait = (ms) => new Promise((r) => setTimeout(r, ms)), error = console.error }: KeeperDeps) {
	let changes = 0
	/** The last settings seen, for when the files cannot be read. */
	let last: Settings = {}

	/** The first usable copy. `unread`: a file is there but could not be opened, so it must not be overwritten yet. */
	function load(): { saved?: Settings; unread: boolean } {
		let unread = false
		for (const file of files)
			try {
				const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
				if (isSettings(parsed)) return { saved: parsed, unread: false }
			} catch (e) {
				const code = (e as NodeJS.ErrnoException).code
				if (code === 'ENOENT') continue
				if (code !== undefined) unread = true
				// Never the message: a JSON error quotes the file, which holds the password.
				error(`settings backup not read (${code ?? 'broken file'}): ${file}`)
			}
		return { unread }
	}

	function save(settings: Settings): void {
		const json = JSON.stringify(settings)
		for (const file of files)
			try {
				let old: string | undefined
				try {
					old = readFileSync(file, 'utf8')
				} catch {}
				if (old === json) continue
				mkdirSync(dirname(file), { recursive: true })
				// Through a temp file: a crash while writing leaves the old copy whole.
				writeFileSync(`${file}.tmp`, json)
				renameSync(`${file}.tmp`, file)
			} catch (e) {
				error(`settings backup not written (${(e as NodeJS.ErrnoException).code}): ${file}`)
			}
	}

	/** Lays what the app sent over the backup, saves the result and hands it back to the app when the app had less. */
	function merge(raw: unknown, keepUnread: boolean): { settings: Settings; unread: boolean } {
		const got = isSettings(raw) ? raw : {}
		const { saved, unread } = load()
		const settings = { ...(saved ?? last), ...got }
		last = settings
		if (!(unread && keepUnread) && Object.keys(settings).length > 0) save(settings)
		if (Object.entries(settings).some(([k, v]) => JSON.stringify(got[k]) !== JSON.stringify(v)))
			set(settings).catch((e) => error(`settings not handed back to the app: ${e instanceof Error ? e.message : String(e)}`))
		return { settings, unread }
	}

	/** An answer of the app to get(): blanks in it are lost values, not the user's choice. */
	const fromApp = (raw: unknown) => merge(isSettings(raw) ? Object.fromEntries(Object.entries(raw).filter(([, v]) => !isBlank(v))) : {}, true)

	return {
		/** At plugin start. Right after the PC boots the files may not be readable yet, so it tries a few times. */
		async start(): Promise<void> {
			const raw = await get()
			const changesBefore = changes
			let { settings, unread } = fromApp(raw)
			apply(settings)
			for (const ms of RETRY_MS) {
				if (!unread && Object.keys(settings).length > 0) return
				await wait(ms)
				if (changes !== changesBefore) return
				const before = JSON.stringify(settings)
				;({ settings, unread } = fromApp(raw))
				if (JSON.stringify(settings) !== before) apply(settings)
			}
		},
		/** Settings the user just changed on the settings screen (or the plugin set itself): a cleared field stays cleared. */
		fromScreen(raw: unknown): Settings {
			changes++
			return merge(raw, false).settings
		},
		/** The settings screen opened: if the app has lost the settings, hand them back so it does not show empty fields. */
		async refresh(): Promise<void> {
			fromApp(await get())
		},
	}
}
