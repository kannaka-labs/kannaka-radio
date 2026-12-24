"""Strip the static slot from script.txt; print the 0-based index of the turn it follows."""
import re, sys, os
d = os.path.dirname(os.path.abspath(__file__))
t = open(os.path.join(d, "script.txt"), encoding="utf-8").read()
P = re.split(r"^\[([A-Z-]+)\]\s*$", t, flags=re.M)[1:]
T = [(P[i], P[i + 1].strip()) for i in range(0, len(P), 2)]
slot = [i for i, x in enumerate(T) if x[0] == "SPACECHILD-SLOT"]
assert len(slot) == 1
H = [x for x in T if x[0] != "SPACECHILD-SLOT"]
assert all(b for _, b in H) and {a for a, _ in H} == {"KANNAKA", "FLAUKOWSKI"}
assert all(H[i][0] != H[i - 1][0] or i == slot[0] for i in range(1, len(H)))
assert H[slot[0] - 1][1].endswith("Listen.")
open(sys.argv[1], "w", encoding="utf-8", newline="\n").write("\n\n".join(f"[{a}]\n{b}" for a, b in H) + "\n")
print(len(H), "turns; static after index", slot[0] - 1)
