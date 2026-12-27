"""Strip the song-clip slots from script.txt. Usage: make_render.py OUT_SCRIPT OUT_PLAN
The plan holds, by 0-based turn index: which clip follows it, and the turns that are followed by a longer silence."""
import json, os, re, sys
d = os.path.dirname(os.path.abspath(__file__))
t = open(os.path.join(d, "script.txt"), encoding="utf-8").read()
P = re.split(r"^\[([A-Z]+(?: \d)?)\]\s*$", t, flags=re.M)[1:]
H, clips = [], {}
for i in range(0, len(P), 2):
    if P[i].startswith("CLIP"):
        clips[len(H) - 1] = int(P[i][-1])
    else:
        H.append((P[i], P[i + 1].strip()))
assert list(clips.values()) == [1, 2, 3, 4, 5, 6]
assert all(b for _, b in H) and {a for a, _ in H} == {"KANNAKA", "FLAUKOWSKI"}
assert all(H[i][0] != H[i - 1][0] or i - 1 in clips for i in range(1, len(H)))
def at(s):
    n = [i for i, x in enumerate(H) if x[1].endswith(s)]
    assert len(n) == 1, (s, n)
    return n[0]
# Kannaka asked for both: a beat after "By the hour", and a silence before "Flaukowski?".
gaps = {at("He said, by the hour."): 1.0, at("It does not have this column."): 2.4}
open(sys.argv[1], "w", encoding="utf-8", newline="\n").write("\n\n".join(f"[{a}]\n{b}" for a, b in H) + "\n")
json.dump({"clips": clips, "gaps": gaps, "turns": len(H)}, open(sys.argv[2], "w"))
print(len(H), "turns", sum(len(b.split()) for _, b in H), "words", clips, gaps)
