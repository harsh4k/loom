// Cuts a reel from your clips. reel-ideas makes a folder per idea under reels.footageDir with
// reel.json (the script) and shot-list.txt; you drop clips 1.mp4, 2.mp4 ... in it. This job joins
// them into one 1080x1920 video with the on-screen text from the script and an optional music bed,
// then puts it in the Inbox. Posting happens only when you approve it there.
import { mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const JOB_ID = 'reel-edit';
const CLIP = /\.(mp4|mov|m4v|webm)$/i;
const MUSIC = /^music\.(mp3|m4a|aac|wav)$/i;
const OUTPUT = 'reel.mp4';
const MAX_SECONDS = 90;
const FONT = process.env.HUB_REEL_FONT || 'C:/Windows/Fonts/arialbd.ttf';

const natural = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
// "0-2s", "25-32s", "3s" -> { start, end } in seconds, or null.
export function beatSpan(text) {
  const match = /(\d+(?:\.\d+)?)\s*(?:-|–|to)\s*(\d+(?:\.\d+)?)/.exec(String(text ?? ''));
  return match && Number(match[2]) > Number(match[1]) ? { start: Number(match[1]), end: Number(match[2]) } : null;
}
// drawtext does not wrap, so the on-screen line is broken into lines of about 22 characters.
export function wrapText(text, width = 22) {
  const lines = [];
  for (const word of String(text ?? '').replace(/\s+/g, ' ').trim().split(' ')) {
    if (lines.length && `${lines.at(-1)} ${word}`.length <= width) lines[lines.length - 1] += ` ${word}`;
    else lines.push(word);
  }
  return lines.slice(0, 5).join('\n');
}
// A path inside an ffmpeg filter: forward slashes, with ':' and quotes escaped.
const filterPath = (file) => file.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");

// The text windows: one per clip when clip and beat counts match, else the script's own timings.
export function textWindows(script, durations) {
  if (script.length === durations.length) {
    let at = 0;
    return script.map((beat, index) => { const start = at; at += durations[index]; return { text: beat.onScreen, start, end: at }; });
  }
  return script.map((beat) => ({ text: beat.onScreen, ...(beatSpan(beat.seconds) ?? { start: 0, end: 0 }) })).filter((item) => item.end > item.start);
}

export function ffmpegArgs({ clips, music, windows, textFiles, output }) {
  const args = ['-y', '-hide_banner', '-loglevel', 'error'];
  clips.forEach((clip) => args.push('-i', clip.file));
  clips.forEach((clip) => { if (!clip.hasAudio) args.push('-f', 'lavfi', '-t', String(clip.duration), '-i', 'anullsrc=r=48000:cl=stereo'); });
  if (music) args.push('-stream_loop', '-1', '-i', music);
  const parts = [];
  let silent = clips.length;
  const pairs = clips.map((clip, index) => {
    parts.push(`[${index}:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,fps=30,format=yuv420p[v${index}]`);
    const audio = clip.hasAudio ? `${index}:a` : `${silent++}:a`;
    parts.push(`[${audio}]aresample=48000,aformat=channel_layouts=stereo[a${index}]`);
    return `[v${index}][a${index}]`;
  });
  parts.push(`${pairs.join('')}concat=n=${clips.length}:v=1:a=1[joined][voice]`);
  let video = 'joined';
  windows.forEach((window, index) => {
    parts.push(`[${video}]drawtext=fontfile='${filterPath(FONT)}':textfile='${filterPath(textFiles[index])}':fontsize=66:fontcolor=white:borderw=5:bordercolor=black@0.85:line_spacing=12:x=(w-text_w)/2:y=h*0.16:enable='between(t,${window.start},${window.end})'[t${index}]`);
    video = `t${index}`;
  });
  if (music) parts.push(`[${silent}:a]volume=0.12[bed]`, '[voice][bed]amix=inputs=2:duration=first:dropout_transition=0[mixed]');
  args.push('-filter_complex', parts.join(';'), '-map', `[${video}]`, '-map', music ? '[mixed]' : '[voice]',
    '-t', String(MAX_SECONDS), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', output);
  return args;
}

export function createReelEditJob({ openInbox, run, ffmpeg = 'ffmpeg', ffprobe = 'ffprobe', profile }) {
  async function probe(file, signal) {
    const { code, output } = await run(ffprobe, ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', file], { signal, timeoutMs: 30_000 });
    if (code !== 0) throw new Error(`ffprobe couldn’t read ${path.basename(file)}.`);
    const info = JSON.parse(output);
    return { duration: Number(info.format?.duration) || 0, hasAudio: (info.streams ?? []).some((stream) => stream.codec_type === 'audio') };
  }

  async function render(folder, reel, clipNames, musicFile, signal) {
    const clips = [];
    for (const name of clipNames) clips.push({ file: path.join(folder, name), ...(await probe(path.join(folder, name), signal)) });
    const windows = textWindows(reel.script ?? [], clips.map((clip) => clip.duration));
    const work = await mkdtemp(path.join(os.tmpdir(), 'loom-reel-'));
    try {
      const textFiles = [];
      for (const [index, window] of windows.entries()) {
        const file = path.join(work, `text-${index}.txt`);
        await writeFile(file, wrapText(window.text));
        textFiles.push(file);
      }
      const temp = path.join(folder, `${OUTPUT}.part.mp4`);
      const { code, output } = await run(ffmpeg, ffmpegArgs({ clips, music: musicFile, windows, textFiles, output: temp }), { signal, timeoutMs: 15 * 60_000 });
      if (code !== 0) { await rm(temp, { force: true }); throw new Error(`ffmpeg failed: ${output.trim().split('\n').at(-1) ?? code}`); }
      await rename(temp, path.join(folder, OUTPUT));
    } finally { await rm(work, { recursive: true, force: true }); }
  }

  return {
    async run({ runId, report = () => {}, signal } = {}) {
      const { reels } = profile();
      if (!reels.footageDir) return { summary: 'Set reels.footageDir in config/profile.json first.' };
      let entries;
      try { entries = await readdir(reels.footageDir, { withFileTypes: true }); }
      catch (error) { if (error.code === 'ENOENT') return { summary: `The footage folder ${reels.footageDir} doesn’t exist yet. The next Reel ideas run creates it.` }; throw error; }
      const inbox = openInbox();
      let made = 0;
      try {
        for (const entry of entries.filter((item) => item.isDirectory() && !item.name.startsWith('_')).sort((a, b) => natural(a.name, b.name))) {
          signal?.throwIfAborted();
          const folder = path.join(reels.footageDir, entry.name);
          const files = await readdir(folder);
          const clipNames = files.filter((name) => CLIP.test(name) && !name.startsWith(OUTPUT)).sort(natural);
          if (!files.includes('reel.json') || !clipNames.length || files.includes('posted.json')) continue;
          const newest = Math.max(...await Promise.all([...clipNames, 'reel.json'].map(async (name) => (await stat(path.join(folder, name))).mtimeMs)));
          const key = `${entry.name}:${Math.floor(newest)}`;
          if (inbox.find(JOB_ID, key)) continue;
          // Clips still being copied: wait until nothing has changed for two minutes.
          if (Date.now() - newest < 2 * 60_000) continue;
          const reel = JSON.parse(await readFile(path.join(folder, 'reel.json'), 'utf8'));
          const musicName = files.find((name) => MUSIC.test(name));
          report(`Cutting “${reel.hook}” from ${clipNames.length} clip${clipNames.length === 1 ? '' : 's'}.`);
          await render(folder, reel, clipNames, musicName ? path.join(folder, musicName) : reels.musicFile || null, signal);
          const caption = [reel.caption, (reel.hashtags ?? []).join(' ')].filter(Boolean).join('\n\n').slice(0, 2200);
          inbox.add({
            jobId: JOB_ID, runId, kind: 'instagram-reel', key, title: `Post reel: ${String(reel.hook).slice(0, 150)}`,
            meta: { file: path.join(folder, OUTPUT), folder, pageId: reel.pageId ?? null, hook: reel.hook },
            body: caption,
          });
          made++;
        }
      } finally { inbox.close(); }
      return { summary: made ? `${made} reel${made === 1 ? '' : 's'} cut and waiting for you in the Inbox.` : 'No new footage to cut.' };
    },
  };
}
