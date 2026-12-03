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


def tag(slide, x, y, label, fill, color=CARD, w=Inches(1.3)):
    s = rect(slide, x, y, w, Inches(0.38), fill)
    s.adjustments[0] = 0.5
    tf = s.text_frame
    tf.margin_top = tf.margin_bottom = 0
    p = tf.paragraphs[0]
    p.alignment = PP_ALIGN.CENTER
    r = p.add_run()
    r.text = label
    r.font.name, r.font.size, r.font.bold = FONT, Pt(13), True
    r.font.color.rgb = color
    return s


def header(slide, no, title, kicker=""):
    bg(slide)
    rect(slide, 0, 0, Inches(0.18), H, GREEN, shape=MSO_SHAPE.RECTANGLE)
    if kicker:
        text(slide, Inches(0.7), Inches(0.35), Inches(9), Inches(0.4), kicker, 13, LIME, True)
    text(slide, Inches(0.7), Inches(0.65), Inches(11.5), Inches(0.9), title, 32, INK, True)
    # フッター
    text(slide, Inches(0.7), Inches(7.0), Inches(8), Inches(0.35),
         "従来のルールベースは本当に安全か？ — Sumi", 10, MUTED)
    text(slide, Inches(12.0), Inches(7.0), Inches(0.8), Inches(0.35), str(no), 10, MUTED,
         align=PP_ALIGN.RIGHT)


def notes(slide, s):
    slide.notes_slide.notes_text_frame.text = s


def picture(slide, name, x, y, w=None, h=None):
    path = SHOTS / name
    pic = slide.shapes.add_picture(str(path), x, y, w, h)
    pic.line.color.rgb = RGBColor(0xD9, 0xDD, 0xD0)
    pic.line.width = Pt(1)
    return pic


# 1. タイトル -------------------------------------------------------------
s = prs.slides.add_slide(BLANK)
bg(s, GREEN)
text(s, Inches(0.9), Inches(1.2), Inches(11), Inches(0.5), "デジタル学園祭「全国情報教育コンテスト」愛知県大会　2026.12.12", 18, LIME, True)
text(s, Inches(0.9), Inches(2.0), Inches(11.5), Inches(2.2),
     ["従来のルールベースは", "本当に安全か？"], 54, CARD, True)
text(s, Inches(0.9), Inches(4.5), Inches(11), Inches(0.6),
     "Sumi — 原文を渡さず、決めた条件を証明する", 24, CARD)
rect(s, Inches(0.9), Inches(5.35), Inches(1.2), Inches(0.06), LIME, shape=MSO_SHAPE.RECTANGLE)
text(s, Inches(0.9), Inches(5.6), Inches(11), Inches(0.5), "チーム名　／　氏名", 18, CARD)
notes(s, "（0:00–0:10）問いかけで始める：「禁止語チェックに通った文書は、本当に安全と言えますか？」")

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
    rect(s, x, Inches(2.0), Inches(3.8), Inches(3.9), CARD, RGBColor(0xDD, 0xE2, 0xD3))
    text(s, x + Inches(0.3), Inches(2.3), Inches(3.3), Inches(0.6), t, 22, GREEN, True)
    text(s, x + Inches(0.3), Inches(3.1), Inches(3.3), Inches(2.6), b.split("\n"), 17, INK)
text(s, Inches(0.7), Inches(6.2), Inches(12), Inches(0.6), "根拠のないものが、根拠になってしまう。", 24, RED, True, align=PP_ALIGN.CENTER)
notes(s, "（0:10–0:40）★コアメッセージ。生成AIを使えば、文章もデータも、誰でも、一瞬で、いくらでも作れるようになりました。でも、それを確かめる人の数は増えていません。確かめきれなくなったとき、私たちは何を信じるでしょうか。「先生がOKしたから」「上の人が確認したから」――つまり、中身ではなく肩書きです。これでは、根拠のないものが根拠になってしまいます。では、今の仕組みの何が問題なのでしょうか？")


LINE = RGBColor(0xDD, 0xE2, 0xD3)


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
     "実験：先頭だけを見る検査は、最初の2例に「全部合格」。でも、文書の後半にある指定語は見逃した。",
     15, INK, True, anchor=MSO_ANCHOR.MIDDLE)
notes(s, "（0:40–1:15）3つの問題を言い切る。\n"
         "話す例：「今の仕組みには3つの問題があります。1つ目は恣意的であること。何を安全とするかは、作った人や管理する人の判断次第です。"
         "2つ目は中央集権的であること。管理者や事業者にデータと判断が集まり、そこが崩れると全部が崩れます。"
         "3つ目は、常に安全とは言えないこと。テストに通っても、それはその時点、その例だけの話です。実際に、先頭だけを見る検査は最初の2例に全部合格しましたが、文書の後半にある指定語は見逃しました。」\n"
         "実験の出典：refs/zenjoukon-2/md/EVALUATION.md「テスト例と文書全体の比較」（意図的に作った対照実験）")

# 4. 解き方 --------------------------------------------------------------
s = prs.slides.add_slide(BLANK)
header(s, 4, "3つの問題を、技術で解く", "APPROACH")
solves = [
    ("恣意的", "ルールを、数学で固定する", "署名付きのルール ＋ Lean による形式検証\n判定が、人や都合で変わらない"),
    ("中央集権的", "誰か一人に預けない", "秘密分散・選択的開示・手元での置き換え\n管理者を信じなくても成り立つ"),
    ("「常に安全」と\n言えない", "その都度、証明する", "ゼロ知識証明・承認の自動失効\n「今のこの状態」が条件を満たすと示す"),
]
for i, (prob, sol, how) in enumerate(solves):
    y = Inches(1.8 + i * 1.65)
    rect(s, Inches(0.7), y, Inches(3.4), Inches(1.4), BG, LINE)
    text(s, Inches(0.9), y, Inches(3.0), Inches(1.4), prob.split("\n"), 20, RED, True, anchor=MSO_ANCHOR.MIDDLE)
    a = s.shapes.add_shape(MSO_SHAPE.RIGHT_ARROW, Inches(4.25), y + Inches(0.5), Inches(0.5), Inches(0.4))
    a.fill.solid(); a.fill.fore_color.rgb = LIME; a.line.fill.background()
    rect(s, Inches(4.9), y, Inches(7.8), Inches(1.4), CARD, LINE)
    text(s, Inches(5.15), y + Inches(0.12), Inches(7.4), Inches(0.5), sol, 22, GREEN, True)
    text(s, Inches(5.15), y + Inches(0.62), Inches(7.4), Inches(0.8), how.split("\n"), 14, INK)
notes(s, "（1:15–1:40）問題と技術を1対1で対応させる。\n"
         "話す例：「Sumi は、この3つを技術で解きます。恣意的なルールは、署名と形式検証で数学的に固定します。"
         "中央集権には、誰か一人にデータを預けない仕組みで対抗します。そして『常に安全』と言えない問題には、その都度、今の状態が条件を満たすことを証明します。」")

# 5. プロダクト一覧（文書） -------------------------------------------------
s = prs.slides.add_slide(BLANK)
header(s, 5, "プロダクト①：文書をつくる・渡す・確かめる", "PRODUCTS")
grid(s, [
    ("プロダクト", "従来の問題点", "Sumi でできること", "解く問題"),
    ("文書の証明", "原文を見せるか、「確認しました」\nという自己申告を信じるしかない", "原文を見せずに「指定語を含まない」\nことをゼロ知識証明で示す", "恣意的"),
    ("Sumi Write", "内部メモや事情が、本文や\nAIへの入力に混ざってしまう", "内部メモは本文生成・AIへ\n渡さない構造で分離する", "常に安全"),
    ("Sumi Gate", "確認した後に内容や宛先が\n変わっても、そのまま配布される", "内容と出力先を認可し、\n変更したら承認が自動で失効", "常に安全"),
    ("Sumi Prove", "合計を示すには、個々の数値を\n相手に渡すしかない", "個々の値を明かさず、\n合計との関係を証明する", "中央集権"),
    ("見えないアンケート", "集計する人が、全員の回答を\n見られてしまう", "個別の回答を表示せず、\n合計だけを出す", "中央集権"),
], Inches(0.7), Inches(1.7), [Inches(2.4), Inches(4.2), Inches(4.0), Inches(1.4)], Inches(0.8), size=15, tag_col=3)
notes(s, "（1:40–2:20）表は全部読まない。「従来は〜するしかなかった → Sumi なら〜できる」を2〜3行だけ読む。")

# 6. プロダクト一覧（AI・医療・企業） ---------------------------------------
s = prs.slides.add_slide(BLANK)
header(s, 6, "プロダクト②：AI・医療・企業へ", "PRODUCTS")
grid(s, [
    ("プロダクト", "従来の問題点", "Sumi でできること", "解く問題"),
    ("Agent Runtime", "AIエージェントの行動は、運用\nルールと開発者を信じるしかない", "署名付きルールの内側でだけ実行。\n予算上限・承認失効・改ざん検出", "恣意的\n常に安全"),
    ("Sumi Boundary", "AIサービスへ送った秘密は、\n相手のサーバー次第", "送る前に手元で秘密を置き換え、\n手元のツール実行時だけ元に戻す", "中央集権"),
    ("医療の選択的開示", "検査結果は丸ごと渡すか、\n病院に問い合わせるしかない", "患者が選んだ項目だけを提示。\n病院の署名で本物だと確認できる", "中央集権"),
    ("共同購入・共同配送", "仲介役に、全社の数量や\n空き容量を預けるしかない", "秘密分散で合計だけを算出。\n各社の値は誰にも見えない", "中央集権"),
], Inches(0.7), Inches(1.7), [Inches(2.4), Inches(4.0), Inches(4.2), Inches(1.4)], Inches(1.0), size=15, tag_col=3)
notes(s, "（2:20–3:00）医療の例を1つだけ具体的に言う。\n"
         "話す例：「たとえば医療では、スポーツクラブに入会するとき、検査結果を全部見せる必要はありません。"
         "『18歳以上』『HbA1c が基準値内』の2つだけを選んで見せ、病院の署名で本物だと確かめられます。」\n"
         "各プロダクトは npm run demo:vision で架空データの自動デモを実行できる。")

# 7. デモ ----------------------------------------------------------------
s = prs.slides.add_slide(BLANK)
header(s, 7, "デモ：原文を見せずに「含まない」を証明", "DEMO")
picture(s, "02-document-proof.png", Inches(0.7), Inches(1.8), h=Inches(4.55))
steps = ["① 架空の連絡文と禁止語を入力", "② ブラウザ内で証明を作成",
         "③ 確認者は証明と公開条件だけで検証 → OK", "④ 条件を改ざん → 拒否"]
for i, st in enumerate(steps):
    y = Inches(1.9 + i * 1.05)
    rect(s, Inches(8.7), y, Inches(4.0), Inches(0.85), RED if i == 3 else CARD, None if i == 3 else LINE)
    text(s, Inches(8.9), y, Inches(3.7), Inches(0.85), st, 16, CARD if i == 3 else INK, True,
         anchor=MSO_ANCHOR.MIDDLE)
text(s, Inches(0.7), Inches(6.5), Inches(12), Inches(0.4),
     "※ 動画を使う場合：assets/videos/文書の証明_学校別設定デモ.mp4（約75秒）を ［挿入］→［ビデオ］で差し替え",
     11, MUTED)
notes(s, "（3:00–3:45）改ざんで拒否される瞬間を一番強く見せる。")

# 8. 根拠 ----------------------------------------------------------------
s = prs.slides.add_slide(BLANK)
header(s, 8, "作って終わりにしない：検証の根拠", "EVIDENCE")
picture(s, "12-lean-policy.png", Inches(6.6), Inches(1.8), w=Inches(6.1))
facts = [("11", "Lean 4 で検査した定理"), ("2,560", "JavaScript実装と照合した条件（各）"),
         ("CI", "全プロダクトのテストを自動実行して公開")]
for i, (big, small) in enumerate(facts):
    y = Inches(1.9 + i * 1.5)
    text(s, Inches(0.7), y, Inches(2.4), Inches(1.0), big, 44, GREEN, True)
    text(s, Inches(3.1), y + Inches(0.3), Inches(3.3), Inches(0.8), small, 16, INK)
text(s, Inches(0.7), Inches(6.3), Inches(5.6), Inches(0.5),
     "検証の前提まで、すべて公開しています", 14, MUTED)
notes(s, "（3:45–4:05）数字で信頼性を示す。")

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
notes(s, "（4:05–4:45）一番ワクワクさせるスライド。「もし〜なったら」で大きく語る。\n"
         "話す例：「今、Sumi はひとつひとつのプロダクトとして動いています。では、もしこれが OS の機能になったらどうでしょう。"
         "コピーも保存も送信も、すべてのアプリの出力を OS が判定し、承認後に変わった内容は外に出ません。"
         "どの AI アプリを使っても、秘密は送る前に置き換えられます。AI エージェントは、証明されたルールの外では動けません。"
         "そして、成績や検査結果は自分の端末が持ち、必要な条件だけを見せられます。"
         "アプリごとのルールに頼る安全から、OS が保証する安全へ。」")

# 10. まとめ -------------------------------------------------------------
s = prs.slides.add_slide(BLANK)
bg(s, GREEN)
text(s, Inches(0.9), Inches(1.4), Inches(11.5), Inches(0.5), "まとめ", 18, LIME, True)
text(s, Inches(0.9), Inches(2.1), Inches(11.5), Inches(2.0),
     ["信頼を、", "肩書きから証明へ。"], 48, CARD, True)
text(s, Inches(0.9), Inches(4.3), Inches(8.8), Inches(1.3),
     ["恣意的でも、中央集権的でもなく、",
      "「何を証明できるか」で信じられる仕組みを。",
      "学校から、AI・医療・企業へ。そして OS へ。"], 17, CARD)
rect(s, Inches(10.2), Inches(4.2), Inches(2.2), Inches(2.2), CARD)
text(s, Inches(10.2), Inches(4.2), Inches(2.2), Inches(2.2), ["QRコード", "（デモURL）"], 14, MUTED,
     align=PP_ALIGN.CENTER, anchor=MSO_ANCHOR.MIDDLE)
text(s, Inches(0.9), Inches(5.9), Inches(9), Inches(0.4),
     "sururu-k.github.io/zenjoukon-2/document-proof/", 14, LIME)
notes(s, "（4:45–5:00）話す例：「AIが文章をいくらでも作れる時代、『上の人が言ったから』を根拠にし続けることはできません。"
         "Sumi は、恣意的でも中央集権的でもなく、何を証明できるかで信じられる仕組みです。"
         "学校から、AI・医療・企業へ。そして OS へ。信頼を、肩書きから証明へ。ありがとうございました。」")

prs.save(OUT)
print("saved", OUT)
