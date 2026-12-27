"""Build GSP-062 on O1. Usage: python3 build_062.py TURN_DIR OUT_DIR plan.json BOOKEND_DIR
Numeric-sorted turns, 0.4 s gaps (longer where the plan says), a song clip after the given turns, then the bookends."""
import json, os, re, subprocess, sys
src, out, planf, book = sys.argv[1:5]
os.makedirs(out, exist_ok=True)
plan = json.load(open(planf))
clips = {int(k): v for k, v in plan["clips"].items()}
gaps = {int(k): v for k, v in plan["gaps"].items()}
ALBUM = "/var/oled/kannaka/music/Bloodshot"
WIN = {1: (52.6, 65.5), 2: (55.8, 73.8), 3: (135.0, 155.2), 4: (56.2, 69.8), 5: (54.2, 64.2), 6: (51.0, 59.6)}
FF = ["ffmpeg", "-nostdin", "-y", "-loglevel", "error"]
MONO = ["-ar", "44100", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "128k"]
def run(c): subprocess.run(c, check=True)
def dur(p):
    return float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", p],
                                capture_output=True, text=True, check=True).stdout.strip())
def lufs(p):
    e = subprocess.run(["ffmpeg", "-nostdin", "-i", p, "-af", "ebur128", "-f", "null", "-"], capture_output=True, text=True).stderr
    return float(re.findall(r"I:\s+(-?[\d.]+) LUFS", e)[-1])
files = sorted((f for f in os.listdir(src) if re.match(r"turn\d+-[A-Z]+\.mp3$", f)), key=lambda f: int(re.match(r"turn(\d+)", f).group(1)))
assert [int(re.match(r"turn(\d+)", f).group(1)) for f in files] == list(range(plan["turns"])), "turns are not 0..n-1"
def sil(s):
    p = os.path.join(out, f"sil{int(s * 1000)}.mp3")
    if not os.path.exists(p):
        run(FF + ["-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", str(s)] + MONO + [p])
    return p
info = {}
for n, (a, b) in WIN.items():
    name = [f for f in os.listdir(ALBUM) if f.startswith(f"0{n} - ")][0]
    p, raw, d = os.path.join(out, f"clip{n}.mp3"), os.path.join(out, f"clip{n}.wav"), b - a
    run(FF + ["-ss", str(a), "-t", str(d), "-i", os.path.join(ALBUM, name), "-ac", "1", "-ar", "44100", raw])
    g = -17.0 - lufs(raw)
    run(FF + ["-i", raw, "-af", f"volume={g:.2f}dB,aresample=176400,alimiter=limit=0.84:level=false,aresample=44100,afade=t=in:d=0.25,afade=t=out:st={d - 1.1:.2f}:d=1.1"] + MONO + [p])
    os.remove(raw)
    info[n] = (name, round(dur(p), 2), lufs(p))
lines = []
add = lambda p: lines.append(f"file '{p}'")
for i, f in enumerate(files):
    add(os.path.join(src, f))
    if i in clips:
        add(sil(0.5)); add(os.path.join(out, f"clip{clips[i]}.mp3")); add(sil(0.5))
    elif i < len(files) - 1:
        add(sil(gaps.get(i, 0.4)))
cc = os.path.join(out, "concat.txt")
open(cc, "w").write("\n".join(lines) + "\n")
dlg = os.path.join(out, "dialogue.mp3")
run(FF + ["-f", "concat", "-safe", "0", "-i", cc, "-c", "copy", dlg])
ep = os.path.join(out, "GSP-062-Bloodshot-Wet-Lab-Party.mp3")
i0, o0 = os.path.join(book, "intro14.mp3"), os.path.join(book, "outro18.mp3")
f = "aformat=sample_rates=44100:channel_layouts=stereo"
run(FF + ["-i", i0, "-i", dlg, "-i", o0, "-filter_complex", f"[0:a]{f}[a0];[1:a]{f}[a1];[2:a]{f}[a2];[a0][a1][a2]concat=n=3:v=0:a=1[o]",
          "-map", "[o]", "-c:a", "libmp3lame", "-b:a", "192k", ep])
s = dur(i0) + dur(dlg) + dur(o0)
print("around 10:", files[9:12], "| clips after:", {files[k]: v for k, v in clips.items()})
print(json.dumps({"clips": info, "dialogue": dur(dlg), "episode": dur(ep), "delta": round(dur(ep) - s, 3), "lufs": lufs(ep)}, indent=1))
