"""Sumi 発表用テンプレート（16:9、骨組み入り）を生成する。

python build_template.py  →  Sumi_発表テンプレート.pptx
"""
from pathlib import Path

from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.shapes import MSO_SHAPE
from pptx.enum.text import PP_ALIGN, MSO_ANCHOR
from pptx.util import Inches, Pt

HERE = Path(__file__).resolve().parent
SHOTS = next(p for p in [HERE.parent / "assets" / "screenshots", HERE.parents[2] / "docs" / "screenshots"] if p.exists())
OUT = HERE / "Sumi_発表テンプレート.pptx"

FONT = "BIZ UDPGothic"
BG = RGBColor(0xF5, 0xF6, 0xEF)       # Sumi の背景色
INK = RGBColor(0x1F, 0x3A, 0x2E)      # 本文の濃い緑
GREEN = RGBColor(0x23, 0x5C, 0x45)    # メインカラー
LIME = RGBColor(0xA9, 0xC4, 0x7F)     # アクセント
MUTED = RGBColor(0x6B, 0x75, 0x6E)    # 補足文字
CARD = RGBColor(0xFF, 0xFF, 0xFB)
RED = RGBColor(0xB5, 0x3A, 0x2E)      # 「見逃し」など強調
AMBER = RGBColor(0xC9, 0x8A, 0x1B)
LINE = RGBColor(0xDD, 0xE2, 0xD3)

W, H = Inches(13.333), Inches(7.5)

prs = Presentation()
prs.slide_width, prs.slide_height = W, H
BLANK = prs.slide_layouts[6]


def bg(slide, color=BG):
    fill = slide.background.fill
    fill.solid()
    fill.fore_color.rgb = color


def text(slide, x, y, w, h, s, size=20, color=INK, bold=False, align=PP_ALIGN.LEFT,
         anchor=MSO_ANCHOR.TOP):
    box = slide.shapes.add_textbox(x, y, w, h)
    tf = box.text_frame
    tf.word_wrap = True
    tf.vertical_anchor = anchor
    tf.margin_left = tf.margin_right = Inches(0.05)
    lines = s if isinstance(s, list) else [s]
    for i, line in enumerate(lines):
        p = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
        p.alignment = align
        p.space_after = Pt(size * 0.35)
        r = p.add_run()
        r.text = line
        f = r.font
        f.name, f.size, f.bold = FONT, Pt(size), bold
        f.color.rgb = color
    return box


def rect(slide, x, y, w, h, fill, line=None, shape=MSO_SHAPE.ROUNDED_RECTANGLE):
    s = slide.shapes.add_shape(shape, x, y, w, h)
    s.fill.solid()
    s.fill.fore_color.rgb = fill
    if line is None:
        s.line.fill.background()
    else:
        s.line.color.rgb = line
        s.line.width = Pt(1)
    s.shadow.inherit = False
    if shape == MSO_SHAPE.ROUNDED_RECTANGLE:
        s.adjustments[0] = 0.08
    return s


def header(slide, no, title, kicker=""):
    bg(slide)
    rect(slide, 0, 0, Inches(0.18), H, GREEN, shape=MSO_SHAPE.RECTANGLE)
    if kicker:
        text(slide, Inches(0.7), Inches(0.35), Inches(9), Inches(0.4), kicker, 13, LIME, True)
    text(slide, Inches(0.7), Inches(0.65), Inches(11.8), Inches(0.9), title, 30, INK, True)
    text(slide, Inches(0.7), Inches(7.0), Inches(8.5), Inches(0.35),
         "従来のルールベースは本当に安全か？ — Sumi（研究用プロトタイプ）", 10, MUTED)
    text(slide, Inches(12.0), Inches(7.0), Inches(0.8), Inches(0.35), f"{no} / 10", 10, MUTED,
         align=PP_ALIGN.RIGHT)


def notes(slide, s):
    slide.notes_slide.notes_text_frame.text = s


def picture(slide, name, x, y, w=None, h=None):
    path = SHOTS / name
    pic = slide.shapes.add_picture(str(path), x, y, w, h)
    pic.line.color.rgb = RGBColor(0xD9, 0xDD, 0xD0)
    pic.line.width = Pt(1)
    return pic


def grid(slide, rows, x, y, widths, row_h, size=13, head_size=14, tag_col=None):
    t = slide.shapes.add_table(len(rows), len(widths), x, y, sum(widths, Inches(0)),
                               row_h * len(rows)).table
    for ci, w in enumerate(widths):
        t.columns[ci].width = w
    for ri, row in enumerate(rows):
        t.rows[ri].height = row_h
        for ci, val in enumerate(row):
            cell = t.cell(ri, ci)
            cell.fill.solid()
            cell.fill.fore_color.rgb = GREEN if ri == 0 else (CARD if ri % 2 else BG)
            cell.margin_left = cell.margin_right = Inches(0.1)
            cell.vertical_anchor = MSO_ANCHOR.MIDDLE
            cell.text = val
            for p in cell.text_frame.paragraphs:
                p.alignment = PP_ALIGN.CENTER if ci == tag_col else PP_ALIGN.LEFT
                for r in p.runs:
                    r.font.name = FONT
                    r.font.size = Pt(head_size if ri == 0 else size)
                    r.font.bold = ri == 0 or ci == 0 or ci == tag_col
                    if ri == 0:
                        r.font.color.rgb = CARD
                    elif ci == 0:
                        r.font.color.rgb = GREEN
                    elif ci == tag_col:
                        r.font.color.rgb = RED
                    else:
                        r.font.color.rgb = INK
    return t


# 1. タイトル -------------------------------------------------------------
s = prs.slides.add_slide(BLANK)
bg(s, GREEN)
text(s, Inches(0.9), Inches(1.1), Inches(11.5), Inches(0.5),
     "デジタル学園祭「全国情報教育コンテスト」愛知県大会　2026.12.12", 18, LIME, True)
text(s, Inches(0.9), Inches(1.9), Inches(11.5), Inches(2.2),
     ["従来のルールベースは", "本当に安全か？"], 52, CARD, True)
text(s, Inches(0.9), Inches(4.35), Inches(11.5), Inches(0.8),
     "Sumi — データを渡さず条件を検証する、5場面の研究用プロトタイプ", 22, CARD)
rect(s, Inches(0.9), Inches(5.35), Inches(1.2), Inches(0.06), LIME, shape=MSO_SHAPE.RECTANGLE)
text(s, Inches(0.9), Inches(5.6), Inches(11), Inches(0.5), "チーム名　／　氏名", 18, CARD)
notes(s, "（0:00–0:10）問いかけで始める：「ルールベースの確認に通った文書やシステムは、本当に安全と言えますか？」")

# 2. 問題 ---------------------------------------------------------------
s = prs.slides.add_slide(BLANK)
header(s, 2, "AI時代、文書は「量産」できてしまう", "PROBLEM")
cards = [
    ("① 量産できる", "生成AIで、文章もデータも\n一瞬でいくらでも作れる"),
    ("② 確かめきれない", "確認する人の数は増えない\n全部を読むのは不可能"),
    ("③ 肩書きが根拠になる", "「上の人が確認したから」が\n中身の根拠の代わりに"),
]
for i, (t, b) in enumerate(cards):
    x = Inches(0.7 + i * 4.1)
    rect(s, x, Inches(2.0), Inches(3.8), Inches(3.9), CARD, LINE)
    text(s, x + Inches(0.3), Inches(2.3), Inches(3.3), Inches(0.6), t, 22, GREEN, True)
    text(s, x + Inches(0.3), Inches(3.1), Inches(3.3), Inches(2.6), b.split("\n"), 17, INK)
text(s, Inches(0.7), Inches(6.15), Inches(12), Inches(0.6),
     "根拠のないものが、根拠になってしまう。", 24, RED, True, align=PP_ALIGN.CENTER)
notes(s, "（0:10–0:40）★コアメッセージ。生成AIで文章もデータも量産できるのに、確かめる人の数は増えていない。確かめきれなくなると、『上の人が確認したから』という肩書きが根拠の代わりになってしまう。")

# 3. 従来の問題 ------------------------------------------------------------
s = prs.slides.add_slide(BLANK)
header(s, 3, "従来の仕組みの、3つの問題", "WHY IT FAILS")
problems = [
    ("恣意的", "何を「安全」とするかが、\n作る人・管理する人次第",
     "「上の人がOKしたから」で通ってしまう"),
    ("中央集権的", "管理者・事業者に、\nデータと判断が集まる",
     "そこが漏れる・間違えると、全部が崩れる"),
    ("「常に安全」と\n言えない", "安全なのは、テストに通った\nその時点・その例だけ",
     "後から内容が変わる、想定外の入力を見逃す"),
]
for i, (t, b, ex) in enumerate(problems):
    x = Inches(0.7 + i * 4.1)
    rect(s, x, Inches(1.8), Inches(3.8), Inches(3.75), CARD, LINE)
    text(s, x + Inches(0.3), Inches(2.0), Inches(3.3), Inches(1.0), t.split("\n"), 26, RED, True)
    text(s, x + Inches(0.3), Inches(3.15), Inches(3.3), Inches(1.2), b.split("\n"), 16, INK, True)
    text(s, x + Inches(0.3), Inches(4.45), Inches(3.3), Inches(0.9), "→ " + ex, 14, MUTED)
rect(s, Inches(0.7), Inches(5.8), Inches(12.0), Inches(0.85), BG, LINE)
text(s, Inches(0.95), Inches(5.8), Inches(11.6), Inches(0.85),
     "対照実験：先頭だけを見る検査は最初の2例に「全部合格」。でも、文書の後半にある指定語は見逃した（md/EVALUATION.md）。",
     15, INK, True, anchor=MSO_ANCHOR.MIDDLE)
notes(s, "（0:40–1:10）3つの問題を言い切る。意図的に作った対照実験で、テスト例に通っても後半の禁止語を見逃すことを再現した。")

# 4. 解き方 --------------------------------------------------------------
s = prs.slides.add_slide(BLANK)
header(s, 4, "3つの問題を、暗号と形式モデルで解く", "APPROACH")
solves = [
    ("恣意的", "条件を署名と数学モデルで固定", "P-256 / Ed25519 署名 ＋ Lean 4 有限モデルとの全通り照合\n判定基準が人や都合で変わらない"),
    ("中央集権的", "生データを一人に預けない", "3者加法的秘密分散・選択的開示・ローカルプロキシ置換\n管理者を信じなくても集計や検証が成り立つ"),
    ("「常に安全」と\n言えない", "今の状態をその都度検証する", "ゼロ知識証明（Noir / Schnorr）・承認の自動失効\n「今のこの状態」が条件を満たすと示す"),
]
for i, (prob, sol, how) in enumerate(solves):
    y = Inches(1.75 + i * 1.48)
    rect(s, Inches(0.7), y, Inches(3.2), Inches(1.3), BG, LINE)
    text(s, Inches(0.9), y, Inches(2.8), Inches(1.3), prob.split("\n"), 19, RED, True, anchor=MSO_ANCHOR.MIDDLE)
    a = s.shapes.add_shape(MSO_SHAPE.RIGHT_ARROW, Inches(4.05), y + Inches(0.45), Inches(0.5), Inches(0.4))
    a.fill.solid(); a.fill.fore_color.rgb = LIME; a.line.fill.background()
    rect(s, Inches(4.7), y, Inches(8.0), Inches(1.3), CARD, LINE)
    text(s, Inches(4.95), y + Inches(0.1), Inches(7.5), Inches(0.45), sol, 20, GREEN, True)
    text(s, Inches(4.95), y + Inches(0.55), Inches(7.5), Inches(0.7), how.split("\n"), 14, INK)
rect(s, Inches(0.7), Inches(6.22), Inches(12.0), Inches(0.6), CARD, LINE)
text(s, Inches(0.95), Inches(6.22), Inches(11.6), Inches(0.6),
     "前提：原文や生データを渡してよい場面なら grep やハッシュで十分。Sumi は「渡せずに確かめたい場面」を扱う。",
     14, GREEN, True, anchor=MSO_ANCHOR.MIDDLE)
notes(s, "（1:10–1:40）最初に『原文を渡せるなら grep やハッシュで十分』と明言した上で、データを渡せずに条件や合計だけ確かめたい場面に暗号と小さな形式モデルを適用する方針を示す。")

# 5. 試作①（学校・文書・集計） -------------------------------------------
s = prs.slides.add_slide(BLANK)
header(s, 5, "試作①：学校・文書・集計（ブラウザで試せる最小実験）", "PROTOTYPES 1/2")
grid(s, [
    ("試作", "従来の問題点", "Sumi の実装と現在の限界", "解く問題"),
    ("文書の証明\n（最小実験）", "原文を渡せば grep で済むが、\n渡さずに条件を確認できない", "Noir + Barretenberg でブラウザ証明\n※512B・4語・完全一致のみ（表記ゆれ不可）", "恣意的\n常に安全"),
    ("Sumi Write", "内部メモや事情が、本文や\nAI入力に混ざってしまう", "内部メモを本文生成へ渡さない構造分離\n※本文欄への手入力は防げない", "常に安全"),
    ("Sumi Gate", "確認後に内容や宛先が\n変わっても配布されてしまう", "内容と出力先を認可・変更で承認失効\n※検出漏れあり・人の確認が必須", "常に安全"),
    ("Sumi Prove", "合計を示すには、個々の\n数値を相手に渡すしかない", "Ristretto255 Pedersen + Schnorr 証明\n※数値が事実であることは証明しない", "中央集権"),
    ("見えない\nアンケート", "集計する人が、全員の\n回答を見られてしまう", "個別回答を出さず合計を示す体験UI\n※公開版は1端末の模擬", "中央集権"),
], Inches(0.7), Inches(1.65), [Inches(2.1), Inches(3.8), Inches(4.7), Inches(1.4)], Inches(0.84), size=13, tag_col=3)
notes(s, "（1:40–2:15）ブラウザで触れる試作群。文書証明は『原文を渡さずに確かめる』最小実験であり、512バイト・4語・完全一致という制約も正直に伝える。")

# 6. 試作②（AI・医療・企業） ---------------------------------------------
s = prs.slides.add_slide(BLANK)
header(s, 6, "試作②：AI・医療・企業（grep では置き換えられない4場面）", "PROTOTYPES 2/2")
grid(s, [
    ("試作", "従来の問題点", "実装した仕組み（npm run demo:vision で動作）", "解く問題"),
    ("Agent Runtime", "AIエージェントの行動は、\n運用ルールと開発者任せ", "P-256 署名付きポリシー・単一ゲート・\n期間支出上限・ハッシュ連鎖監査ログ", "恣意的\n常に安全"),
    ("Sumi Boundary", "AIサービスへ送った秘密は、\n相手のサーバー次第", "127.0.0.1 ローカルプロキシで秘密をハンドル置換。\n手元のツール実行時だけ元へ戻す", "中央集権"),
    ("医療の\n選択的開示", "検査結果は丸ごと渡すか、\n病院へ問い合わせるしかない", "SD-JWT風ソルト付きハッシュ＋Ed25519 署名で\n選んだ項目だけ提示。同意撤回・k-of-n 緊急開示", "中央集権"),
    ("共同購入・\n共同配送", "仲介役に、全社の数量や\n空き容量を預けるしかない", "Ristretto255 3者加法的秘密分散＋ビット分解\nOR 範囲証明＋二重提出拒否・最小3社制約", "中央集権"),
], Inches(0.7), Inches(1.65), [Inches(2.1), Inches(3.6), Inches(4.9), Inches(1.4)], Inches(1.02), size=13, tag_col=3)
notes(s, "（2:15–3:00）ここが grep やハッシュでは置き換えられない本命の4場面。医療（選んだ2項目だけ提示＋病院の署名で検証）と共同購入（3者秘密分散で個別値を見せず合計のみ復元）を具体的に話す。")

# 7. デモ ----------------------------------------------------------------
s = prs.slides.add_slide(BLANK)
header(s, 7, "デモ：原文を見せずに「含まない」を証明（最小実験）", "DEMO")
picture(s, "02-document-proof.png", Inches(0.7), Inches(1.75), h=Inches(4.35))
steps = ["① 架空の連絡文と禁止語を入力", "② ブラウザ内 WASM で証明を作成",
         "③ 確認者は証明と公開条件だけで検証 → OK", "④ 条件を改ざん → 拒否"]
for i, st in enumerate(steps):
    y = Inches(1.85 + i * 1.0)
    rect(s, Inches(8.6), y, Inches(4.1), Inches(0.82), RED if i == 3 else CARD, None if i == 3 else LINE)
    text(s, Inches(8.8), y, Inches(3.75), Inches(0.82), st, 15, CARD if i == 3 else INK, True,
         anchor=MSO_ANCHOR.MIDDLE)
text(s, Inches(0.7), Inches(6.28), Inches(12.0), Inches(0.55),
     "位置づけ：512B・4語・完全一致の最小実験（実用アプリではない）。動画差し替え可：sumi/submission/文書の証明_学校別設定デモ.mp4",
     12, MUTED)
notes(s, "（3:00–3:40）改ざんで拒否される瞬間を見せる。『512バイト・4語・完全一致の最小実験であり、見せずに証明する配管がブラウザ内で動くことの確認』と一言添える。")

# 8. 根拠と限界 -----------------------------------------------------------
s = prs.slides.add_slide(BLANK)
header(s, 8, "検証できた範囲と、証明対象外（限界）", "EVIDENCE & LIMITS")
picture(s, "12-lean-policy.png", Inches(6.8), Inches(1.7), w=Inches(5.9))
rect(s, Inches(0.7), Inches(1.7), Inches(5.8), Inches(2.5), CARD, LINE)
text(s, Inches(0.95), Inches(1.82), Inches(5.3), Inches(0.45), "検証できていること", 18, GREEN, True)
text(s, Inches(0.95), Inches(2.3), Inches(5.3), Inches(1.8), [
    "• Lean 4：Policy.lean（11定理・2,560通り）と",
    "  Agent.lean（5定理・32通り）を JS 判定と全通り照合",
    "• 75本の自動テスト（暗号・5場面デモ・ブラウザ証明）を",
    "  GitHub Actions (CI) で自動実行して公開",
], 14, INK)
rect(s, Inches(0.7), Inches(4.4), Inches(5.8), Inches(2.35), CARD, RED)
text(s, Inches(0.95), Inches(4.52), Inches(5.3), Inches(0.45), "証明対象外・現在の限界（正直に明記）", 18, RED, True)
text(s, Inches(0.95), Inches(5.0), Inches(5.3), Inches(1.7), [
    "• 表記ゆれ・画像・未指定の個人情報は検出不可",
    "• ランタイム本体・JS実行系・ブラウザ・OS全体は未証明",
    "• すべて架空データ専用・外部監査未実施・実利用検証は未実施",
], 14, INK)
notes(s, "（3:40–4:10）Lean 4 で証明しているのは有限な判定表（2,560通りと32通り）であり、OSやJS全体ではないことを正直に示す。保証範囲を隠さないこと自体が安全性設計の一部。")

# 9. OSネイティブの構想 ----------------------------------------------------
s = prs.slides.add_slide(BLANK)
bg(s, INK)
text(s, Inches(0.7), Inches(0.35), Inches(9), Inches(0.4), "WHAT IF", 13, LIME, True)
text(s, Inches(0.7), Inches(0.65), Inches(12), Inches(0.9), "もし Sumi が、OS のネイティブ機能になったら", 32, CARD, True)
oses = [
    ("コピー・保存・送信", "すべてのアプリの出力を OS が判定。\n承認後に変わった内容は外へ出ない"),
    ("すべての AI アプリ", "OS の境界が、送信前に\n秘密を自動で置き換える"),
    ("AI エージェント", "証明されたルールの外の操作は、\nOS が実行しない"),
    ("自分のデータ", "成績・検査結果・身分証を端末が持ち、\n必要な条件だけを提示する"),
]
for i, (t, b) in enumerate(oses):
    x = Inches(0.7 + (i % 2) * 6.15)
    y = Inches(1.8 + (i // 2) * 2.05)
    rect(s, x, y, Inches(5.85), Inches(1.8), GREEN)
    text(s, x + Inches(0.3), y + Inches(0.2), Inches(5.3), Inches(0.5), t, 22, LIME, True)
    text(s, x + Inches(0.3), y + Inches(0.8), Inches(5.3), Inches(0.9), b.split("\n"), 16, CARD)
text(s, Inches(0.7), Inches(6.05), Inches(12), Inches(0.7),
     "アプリごとのルールから、OS が保証する安全へ。", 28, CARD, True, align=PP_ALIGN.CENTER,
     anchor=MSO_ANCHOR.MIDDLE)
notes(s, "（4:10–4:45）ここまでは研究プロトタイプ。将来構想として『もし OS レベルで動いたら』を大きく語る。")

# 10. まとめ -------------------------------------------------------------
s = prs.slides.add_slide(BLANK)
bg(s, GREEN)
text(s, Inches(0.9), Inches(1.3), Inches(11.5), Inches(0.5), "まとめ", 18, LIME, True)
text(s, Inches(0.9), Inches(2.0), Inches(11.5), Inches(2.0),
     ["信頼を、", "肩書きから証明へ。"], 48, CARD, True)
text(s, Inches(0.9), Inches(4.2), Inches(8.8), Inches(1.5),
     ["原文を渡さず確かめる最小実験から、",
      "AI・医療・企業で動く暗号プロトタイプまで実装しました。",
      "限界を明記しながら、検証できる信頼の仕組みを探究しています。"], 17, CARD)
rect(s, Inches(10.2), Inches(4.2), Inches(2.2), Inches(2.2), CARD)
text(s, Inches(10.2), Inches(4.2), Inches(2.2), Inches(2.2), ["QRコード", "（デモURL）"], 14, MUTED,
     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE)
text(s, Inches(0.9), Inches(6.0), Inches(9.5), Inches(0.4),
     "https://sururu-k.github.io/zenjoukon-2/document-proof/", 14, LIME)
notes(s, "（4:45–5:00）締め。『AIが文章をいくらでも作れる時代、肩書きを根拠にし続けることはできません。Sumi は、限界も明記しながら、何を証明できるかで信じられる仕組みを5つの場面で試作しました。信頼を、肩書きから証明へ。ありがとうございました。』")

prs.save(OUT)
print("saved", OUT)
