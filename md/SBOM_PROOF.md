# SBOMの依存経路を秘匿して証明する

CycloneDX 1.4〜1.6またはSPDX 2.2/2.3のJSONに記載された依存関係からMerkle Treeを作成する。指定した始点と終点の間の経路について、中間ノードとMerkle経路を隠してNoir/Barretenbergで証明・検証する。

## 準備

Node.jsの依存関係を `npm ci` で導入し、Noir `nargo` 1.0.0とBarretenberg `bb` 6.0.0を別途用意する。次の例は `sumi` ディレクトリで実行する。パスフレーズは12文字以上とし、環境変数の漏洩やシェル履歴に注意する。

```sh
export SUMI_NARGO=/path/to/nargo
export SUMI_BB=/path/to/bb
export SUMI_SBOM_PASSWORD='架空の12文字以上のパスフレーズ'
node scripts/sbom-proof.mjs snapshot input-sbom.json private-snapshot.json root.json
node scripts/sbom-proof.mjs prove private-snapshot.json '始点のSBOM識別子' '終点のSBOM識別子' proof.json
node scripts/sbom-proof.mjs verify proof.json trusted-root.json '始点のSBOM識別子' '終点のSBOM識別子'
```

`snapshot` は秘密の依存グラフ・salt・ダミー葉をパスフレーズで暗号化して保存し、公開rootを別ファイルに出力する。出力先は既存ファイルを上書きしない。`prove` は有向グラフの経路を探索し、各辺のMerkle包含と辺の接続を証明する。`verify` は**証明からではなく別の信頼できる経路で得た** `trusted-root.json` と、期待する始点・終点を使う。回路と検証鍵は手元のソースから再生成するため、そのソースとツールも信頼できる経路で取得すること。

## 対応範囲と注意

- CycloneDXは `bom-ref` と `dependencies[].ref` / `dependsOn`、SPDXは `packages[].SPDXID` と `DEPENDS_ON` / `DEPENDENCY_OF` を使う。未登録の参照は拒否する。その他の関係は依存経路に含めない。
- 最大4096辺、証明する経路は1〜32辺。固定された上限内の任意の始点・終点を指定できる。入力にない経路の証明は作らない。
- 始点・終点は識別子から決定的に計算したハッシュで公開される。候補が少ない場合は推測され得る。経路長と木の深さも公開される。中間部品、枝とsaltは証明に含めない。
- SBOMの完全性、発行者、実行中のソフトウェアやCVE情報との一致は証明しない。依存が存在しないことの証明でもない。
- 秘密スナップショットの紛失やパスフレーズ漏洩に注意する。証明生成中は秘密の入力がローカルの一時ディレクトリに書かれ、通常終了時に削除される。強制終了時の残存、同一端末の侵害、メモリ消去は保証しない。
- 実装・回路は未監査の研究用であり、生成される回路と証明生成時間は経路長と木の深さに応じて増える。

このリポジトリの `package-lock.json` から `npm sbom --sbom-format cyclonedx --package-lock-only` で作成したSBOM（42辺）で、直接依存と2辺の間接依存の証明・検証を確認した。
