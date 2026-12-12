"""Puts audio under the recorded walkthrough: the narration clips at the moments their captions appeared, plus a
small background track made here from sine waves (no samples, so no copyright questions). The music ducks under
the voice. Output: an H.264 + AAC MP4, which LinkedIn prefers.

    python tests/demo/mix.py <video.webm> <out.mp4>
    python tests/demo/mix.py --check <video.webm>     (exit 1 if the recording stalled)

Needs a full FFmpeg (pip install --user imageio-ffmpeg); the one Playwright installs has no audio encoders.
Run tests/demo/tts.ps1 and then the walkthrough first, so test-results/demo-voice/ has the clips and timeline.json.
"""
import json
import math
import random
import re
import struct
import subprocess
import sys
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
VOICE = ROOT / 'test-results' / 'demo-voice'
RATE = 22050
BPM = 100


def ffmpeg_exe() -> str:
    import imageio_ffmpeg  # noqa: PLC0415 (only needed here)
    return imageio_ffmpeg.get_ffmpeg_exe()


def hz(midi: float) -> float:
    return 440.0 * 2 ** ((midi - 69) / 12)


def make_music(path: Path) -> None:
    """A 4-bar loop: Fmaj7 · Em7 · Dm7 · Cmaj7 as a soft pad, a plucked arpeggio, bass on 1 and 3, a quiet beat."""
    chords = [(41, [53, 57, 60, 64]), (40, [52, 55, 59, 62]), (38, [50, 53, 57, 60]), (36, [48, 52, 55, 59])]
    beat = 60 / BPM
    bar = 4 * beat
    n = int(round(4 * bar * RATE))
    rnd = random.Random(7)
    noise = [rnd.uniform(-1, 1) for _ in range(int(0.05 * RATE))]
    two_pi = 2 * math.pi
    out = []
    for i in range(n):
        t = i / RATE
        b = int(t // bar) % 4
        p = t - b * bar
        bass_note, tones = chords[b]
        # pad: chord tones, slightly detuned pairs, faded in and out over the bar so changes never click
        env = min(1.0, p / 0.35, (bar - p) / 0.35)
        pad = 0.0
        for m in tones:
            f = hz(m)
            pad += math.sin(two_pi * f * 1.0015 * t) + math.sin(two_pi * f * 0.9985 * t)
        pad *= 0.045 * env
        # arpeggio: eighth notes an octave up, bell-like pluck
        e = beat / 2
        k = int(p // e)
        q = p - k * e
        m = tones[[0, 1, 2, 3, 2, 1, 2, 3][k % 8]] + 12
        f = hz(m)
        pluck = min(1.0, q / 0.004) * math.exp(-q * 7)
        arp = (math.sin(two_pi * f * q) + 0.25 * math.sin(two_pi * 3 * f * q)) * pluck * 0.11
        # bass on beats 1 and 3
        bq = p % (2 * beat)
        bass = math.sin(two_pi * hz(bass_note) * bq) * min(1.0, bq / 0.01) * math.exp(-bq * 2.2) * 0.28
        # beat: soft kick on every beat, a tiny hat on the off-beats
        kq = p % beat
        kick = math.sin(two_pi * (45 + 70 * math.exp(-kq * 30)) * kq) * math.exp(-kq * 18) * 0.22
        hq = (p + beat / 2) % beat
        hat = noise[min(int(hq * RATE), len(noise) - 1)] * math.exp(-hq * 90) * 0.035 if hq < 0.05 else 0.0
        out.append(pad + arp + bass + kick + hat)
    peak = max(abs(x) for x in out) or 1.0
    with wave.open(str(path), 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(b''.join(struct.pack('<h', int(x / peak * 0.85 * 32767)) for x in out))


def video_seconds(ff: str, video: Path, fallback: float) -> float:
    r = subprocess.run([ff, '-hide_banner', '-i', str(video), '-f', 'null', '-'], capture_output=True, text=True)
    times = re.findall(r'time=(\d+):(\d+):([\d.]+)', r.stderr)
    if times:
        h, m, s = times[-1]
        return int(h) * 3600 + int(m) * 60 + float(s)
    return fallback


def marker_flips(ff: str, video: Path) -> list[float]:
    """Seconds at which the 8 px corner marker changes between dark and white (see speak() in the walkthrough)."""
    fps = 25
    raw = subprocess.run([ff, '-hide_banner', '-loglevel', 'error', '-i', str(video), '-vf',
                          f'fps={fps},crop=4:4:iw-6:ih-6,scale=1:1:flags=area,format=gray', '-f', 'rawvideo', '-'],
                         capture_output=True, check=True).stdout
    flips, white = [], False
    for i, level in enumerate(raw):
        if (level > 128) != white:
            white = not white
            flips.append(i / fps)
    return flips


def main() -> None:
    ff = ffmpeg_exe()
    tl = json.loads((VOICE / 'timeline.json').read_text(encoding='utf-8-sig'))
    if sys.argv[1] == '--check':
        # The browser's screen capture sometimes stalls; then the later markers are missing from the video.
        found = len(marker_flips(ff, Path(sys.argv[2])))
        print(f'{found} of {len(tl["timeline"])} narration markers are in the video')
        sys.exit(0 if found == len(tl['timeline']) else 1)
    video, out = Path(sys.argv[1]), Path(sys.argv[2])
    dur = video_seconds(ff, video, tl['videoMs'] / 1000)
    flips = marker_flips(ff, video)
    if len(flips) == len(tl['timeline']):
        for item, at in zip(tl['timeline'], flips):
            item['t'] = at * 1000
    else:
        print(f'warning: found {len(flips)} marker flips for {len(tl["timeline"])} lines; using the wall clock')
    music = VOICE / 'music.wav'
    make_music(music)

    args = [ff, '-y', '-hide_banner', '-loglevel', 'error', '-i', str(video), '-stream_loop', '-1', '-i', str(music)]
    parts = []
    for j, item in enumerate(tl['timeline']):
        args += ['-i', str(VOICE / item['file'])]
        ms = max(0, int(item['t']))
        parts.append(f"[{j + 2}:a]aformat=sample_rates=44100:channel_layouts=mono,adelay={ms}:all=1[v{j}]")
    voices = ''.join(f'[v{j}]' for j in range(len(tl['timeline'])))
    fade_out = max(0.0, dur - 4)
    parts += [
        f"{voices}amix=inputs={len(tl['timeline'])}:normalize=0:duration=longest,volume=1.5,asplit=2[voice][key]",
        f"[1:a]aformat=sample_rates=44100:channel_layouts=mono,lowpass=f=5500,volume=0.16,"
        f"afade=t=in:d=2,afade=t=out:st={fade_out:.2f}:d=4[music]",
        "[music][key]sidechaincompress=threshold=0.02:ratio=8:attack=30:release=600[ducked]",
        "[ducked][voice]amix=inputs=2:normalize=0:duration=first,volume=2.0,alimiter=limit=0.89,"
        "aformat=channel_layouts=stereo[a]",
        "[0:v]drawbox=x=iw-8:y=ih-8:w=8:h=8:color=black:t=fill[vid]",
    ]
    args += ['-filter_complex', ';'.join(parts), '-map', '[vid]', '-map', '[a]', '-t', f'{dur:.2f}',
             '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
             '-c:a', 'aac', '-b:a', '192k', str(out)]
    subprocess.run(args, check=True)
    print(f'{out} ({dur:.1f} s, {len(tl["timeline"])} narration lines)')


if __name__ == '__main__':
    main()
