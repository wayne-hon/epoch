# Epoch 閺傚洦銆?

鏉╂瑩鍣烽弰?Epoch 閻ㄥ嫬鏁稉鈧弬鍥ㄣ€傞崗銉ュ經閵嗗倹鏋冨锝嗗瘻**閻劑鈧?*閸掑棗娲撶仦鍌︾礉楠炶泛褰堥張鍝勬珤濡偓閺屻儳瀹抽弶鐕傜礄`pnpm docs:check`閿涘鈧?

```
docs/
  README.md          閳?娴ｇ姴婀潻娆撳櫡閿涙氨鍌ㄥ?+ 閺傚洦銆傜憴鍕灟
  architecture.md    閳?閻滄媽顢戦幀缁樼仸閺嬪嫸绱欓崬顖欑閺夊啫鈻夐敍?  history.md         閳?閺冨爼妫跨痪澶哥瑢閸忔娊鏁崘宕囩摜閿涘牆鏁稉鈧崗浣筋啅閻ㄥ嫧鈧粏顔囪ぐ鏇椻偓婵撶礆
  conventions.md / roadmap.md / delivery-plan.md
  design/       12 缁? 闂€鎸庢埂鐠佹崘顓搁敍姘礋娴犫偓娑?  subsystems/   20 缁? 鐎涙劗閮寸紒鐔活嚛閺勫函绱伴悳鏉挎躬閹簼绠炲銉ょ稊閵嗕礁顨栫痪锔衡偓浣界珶閻?  operations/    5 缁? 鏉╂劗娣憴鍕瘱閿涙俺顩﹂幍褑顢戦惃鍕潐閸?  data/          2 娑? 閺堝搫娅掗崣顖濐嚢娴溠呭⒖閿涘牊甯伴柦鍫熷Г閸涘鈧礁鐔€閸?JSON閿?  assets/screenshots/ 閻ｅ矂娼伴幋顏勬禈
```

## 韫囶偊鈧喎顕遍懜?

| 閹存垶鍏傞垾?                                | 閻绻栭柌?                                                                                                                 |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 娴滃棜袙閺佺繝缍嬮弸鑸电€?                   | [architecture.md](./architecture.md)                                                                                        |
| 閻鐓囨稉顏勭摍缁崵绮?                     | [subsystems/](./subsystems)                                                                                                 |
| 閹恒儲鏆熼幑顔界爱 / 閹广垹宸堕崯?           | [design/interface-layer.md](./design/interface-layer.md)閵嗕箷design/vendor-abstraction.md](./design/vendor-abstraction.md) |
| 閺屻儲鏆熼幑顔界爱濞撳懎宕?                  | [design/data-sources.md](./design/data-sources.md)閵嗕箷design/data-sources-catalog.md](./design/data-sources-catalog.md)   |
| 閸嬫岸鍣洪崠?/ 閻炲棜袙妤犲矁鐦夋稉搴ㄦ闂?  | [design/quant-os.md](./design/quant-os.md)閵嗕箷subsystems/gates.md](./subsystems/gates.md)                                 |
| 閺屻儴绻嶇紒纾嬵潐閸?                        | [operations/](./operations)                                                                                                 |
| 閺屻儲鐓囨稉顏勫枀鐎规矮璐熸禒鈧稊鍫ｇ箹閺? | [history.md](./history.md)                                                                                                  |

## 閸愭瑦鏋冨锝囨畱鐟欏嫬鍨敍鍫⑩€栭幀褝绱?

### 1. 閸忓牆缍婄猾浼欑礉閸愬秴濮╃粭?

| 閸愬懎顔?                                                                         | 閺€鎯ф憿                                           |
| --------------------------------------------------------------------------------- | -------------------------------------------------- |
| 娑撹桨绮堟稊鍫ｇ箹閺嶇柉顔曠拋掳鈧浇娉曢悧鍫熸拱閺堝鏅?                         | `design/`                                          |
| 瑜版挸澧犵悰灞艰礋閵嗕竸PI 婵傛垹瀹抽妴浣搞亼鐠愩儴顕㈡稊澶堚偓浣稿嚒閻儳宸遍崣? | `subsystems/`                                      |
| 娴兼俺顫﹂弮銉ョ埗閹笛嗩攽/閹烘帗鐓￠惃鍕潐閸?                                   | `operations/`                                      |
| 閺冨爼妫跨痪瑁も偓浣稿彠闁款喖鍠呯粵鏍モ偓浣稿嚒鎼寸喎绱旈崑姘《                 | `history.md`閿?*閸欘亝婀佹潻娆庣娑擃亝鏋冩禒?*閿? |
| 閺堝搫娅掗崣顖濐嚢娴溠呭⒖閿涘湞SON 閹躲儱鎲￠妴浣哥唨閸戝棙鏆熼幑顕嗙礆           | `data/`                                            |

### 1.1 `design/` 閸欘亜鍟撻妴宀€骞囬崷銊︽Ц娴犫偓娑斿牄鈧?

鐠佹崘顓搁弬鍥ㄣ€傞弰?*鐟欏嫯瀵?*閿涘奔绗夐弰顖氱磻閸欐垶妫╃拋甯窗

- 閸愭瑧绮ㄧ拋鎭掆偓浣割殩缁撅负鈧椒绗夐崣姗€鍣洪妴浣界珶閻ｅ矉绱辨稉宥呭晸閵嗗本鍨滄禒顑夸簰閸撳秶鏁?X閿涘苯鎮楅弶銉︽暭閹?Y閵嗗秲鈧?- 娑撳秴鍟撻崘宕囩摜閺冦儲婀￠妴浣哄Ц閹緤绱欏鎻掔暰/闁偓閸︾尨绱氶妴渚€鍣风粙瀣暥缂傛牕褰块敍鍦?閿涘鈧礁鐤勫ù瀣）閺堢喆鈧浇绻樻惔锔肩礄鐏忔碍婀鈧慨瀣剁礆閵?- 閺傝顢嶇€佃鐦崣顏勬躬韫囧懘銆忕憴锝夊櫞閵嗗奔璐熸禒鈧稊鍫滅瑝閼充粙鈧褰熸稉鈧弶陇鐭鹃妴宥嗘閸戣櫣骞囬敍宀€鏁ら悳鏉挎躬閺冨爼妾叉潻浼存閸掕绱濇稉宥呬粵閺冨爼妫块崣娆庣皑閵?- 閸樺棗褰堕崘宕囩摜娑撳骸褰夐弴鏉戝斧閸ョ姵鏂?[history.md](./history.md)閵嗕繖docs:check` 娴兼碍澹傞幓?`design/` 娑擃厾娈戦崢鍡楀蕉閺嶅洩顔囬獮鑸靛Г闁挎瑣鈧?
### 2. 姒涙顓婚弴瀛樻煀閿涘奔绗夐弬鏉跨紦

- 閺傛壆澹掗幀?閳?閸忓牊澹樼€电懓绨?`subsystems/*.md` 閺囧瓨鏌婇敍?*閹靛彞绗夐崚鏉款嚠鎼存梹鏋冩禒鑸靛閺傛澘缂?*閿涘奔绗栨稉鈧稉顏嗗閹冨涧閼宠姤婀佹稉鈧弧鍥モ偓?- 缁備焦顒涙稉鍝勫礋濞嗏€叉崲閸斅扳偓浣稿礋鏉烆喖绱戦崣鎴炴煀瀵ょ儤鏋冨锝冣偓鍌濈箖缁嬪鍟撴潻?commit message 閹存牕顕拠婵撶礉娑撳秴鍟撻弬鍥ㄣ€傞妴?- 缁備焦顒?`mN-review.md`閵嗕梗task-XX.md`閵嗕梗notes-閺冦儲婀?md` 鏉╂瑧琚稉鈧▎鈩冣偓褎鏋冩禒璁圭礄`docs:check` 娴兼氨娲块幒銉﹀Г闁挎瑱绱氶妴?
### 3. 閺傚洣娆㈡０鍕暬閿涘牐绉存禍鍡楀帥閸氬牆鑻熼敍?

| 閻╊喖缍?              | 娑撳﹪妾? |
| --------------------- | --------- |
| `design/`             | 15 缁?    |
| `subsystems/`         | 25 缁?    |
| `operations/`         | 8 缁?     |
| 閸忋劋绮?`docs/**.md` | 60 缁?    |

鐡掑懓绻冩稉濠囨閺冭绱?*閸忓牆鎮庨獮璺烘倱缁粯鏋冨?*閿涘矁鈧奔绗夐弰顖滄埛缂侇厼濮為弬鍥︽閵?

### 4. 濮ｅ繒鐦掗弬鍥ㄣ€傞惃鍕祼鐎规氨绮ㄩ弸?

````markdown
# 閺嶅洭顣介敍鍫滅閸欍儴鐦界拠瀛樼娑撳顣介敍?

> 閻樿埖鈧緤绱伴悳鎷岊攽 | 閺堚偓閸氬孩鐗崇€电櫢绱癥YYY-MM-DD | 閻╃鍙ф禒锝囩垳閿涙俺鐭惧?
## 缂佹捁顔?/ 婵傛垹瀹?      閳?閸忓牏绮伴懗鐣屾暏閻ㄥ嫪绗㈢憲?

## 閸欙絽绶炴稉搴ょ珶閻?       閳?閸楁洑缍呴妴渚€妲囬崐鍏兼降濠ф劑鈧礁銇戠拹銉嚔娑?

## 瀹歌尙鐓＄紓鍝勫經          閳?娑撳秷顥婃担婊冪暚閺?```

- 閺嶅洭顣芥稉宥呭晸閵嗗瞼顑?N 鏉烆喓鈧秲鈧xx閵嗗秲鈧?- 缂佹捁顔戣箛鍛淬€忛張澶庣槈閹诡噯绱伴崨鎴掓姢閵嗕礁鐤勫ù瀣殶鐎涙ぜ鈧焦鏋冩禒鎯扮熅瀵板嫸绱辨稉宥呭晸閺冪姵纭舵宀冪槈閻ㄥ嫨鈧苯鍑＄€瑰本鍨氶妴宥冣偓?- 闂冨牆鈧棿绗岀敮鎼佸櫤**娑撳秵澧滈幎?*閿涙艾鍟撳〒鍛降濠ф劧绱欐禒锝囩垳閺傚洣娆?`data/`閿涘绱濇禒銉ゅ敩閻椒璐熼崙鍡愨偓?- 婢舵牠鍎存径杈Е濠ф劘顩﹂崘娆愮閵嗗奔绗夐崣顖滄暏 + 娑撹桨绮堟稊鍫涒偓宥忕礉娑撳秷顩﹂惇浣烘殣閵?
### 5. 閻㈢喎鎳￠崨銊︽埂

| 閹懎鍠?                                     | 婢跺嫮鎮?                                                                                             |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 閺傚洦銆傞幓蹇氬牚閻ㄥ嫪鍞惍浣稿嚒閸掔娀娅? | 閻╁瓨甯撮崚鐘绘珟閺傚洦銆傞敍鍫熷灗閸氬牆鑻熸潻娑欐禌娴狅絾鏋冨锝忕礆                                |
| 鐞氼偅鏌婄拋鎹愵吀閸欐牔鍞?                  | 閸掔姵妫弬鍥ㄣ€傞敍宀€绮ㄧ拋鍝勮嫙閸忋儲鏌婇弬鍥ㄣ€傞敍娌梙istory.md` 鐠侀绔寸悰灞藉枀缁涙牕褰夐弴? |
| 闂€鎸庢埂閺堫亝鐗崇€电櫢绱? 90 婢垛晪绱?     | `docs:check` 閸欘亣顒熼崨濠忕幢娑撳顐奸弨鐟板З閺冭埖鐗崇€电懓鑻熼弴瀛樻煀閺冦儲婀?                   |
| 娑撯偓濞嗏剝鈧嗩唶瑜?                       | 娑撳秴缂撻弬鍥︽閿涙稓绮ㄧ拋楦跨箻閻滄媽顢戦弬鍥ㄣ€傞敍灞炬闂傚鍤庢潻?`history.md`                 |

### 6. 闁剧偓甯存稉搴㈩梾閺?

- 閸愬懘鍎撮柧鐐复閻?*閻╃顕捄顖氱窞**閿涘瞼顩﹀銏犵穿閻劌鍑￠崚鐘绘珟閻╊喖缍嶉敍鍧刪istory/reviews/`閵嗕梗architecture-notes/`閵嗕梗screenshots/` 闁棄鍑℃惔鐔风磾閿涘鈧?- 閹绘劒姘﹂崜宥堢箥鐞涘矉绱?
```bash
pnpm docs:check
```
````

濡偓閺屻儱鍞寸€圭櫢绱伴崸蹇涙懠閵嗕浇顫︾粋浣诡剾閻ㄥ嫭鏋冩禒璺烘倳閵嗕胶娲拌ぐ鏇熸瀮娴犲爼顣╃粻妞尖偓涓? 缂傚搫銇戦妴浣界箖閺冩儼鐭惧鍕穿閻劊鈧?

## 缁便垹绱?

### design/

[markets](./design/markets.md) 璺?[database](./design/database.md) 璺?[embedded-db](./design/embedded-db.md) 璺?[interface-layer](./design/interface-layer.md) 璺?[vendor-abstraction](./design/vendor-abstraction.md) 璺?[data-sources](./design/data-sources.md) 璺?[data-sources-catalog](./design/data-sources-catalog.md) 璺?[quant-os](./design/quant-os.md) 璺?[agent-harness](./design/agent-harness.md) 璺?[ashare-playbook](./design/ashare-playbook.md) 璺?[platforms](./design/platforms.md) 璺?[i18n-theme](./design/i18n-theme.md)

### subsystems/

[roles](./subsystems/roles.md) 璺?[risk](./subsystems/risk.md) 璺?[gates](./subsystems/gates.md) 璺?[attribution](./subsystems/attribution.md) 璺?[paper](./subsystems/paper.md) 璺?[portfolio-snapshot](./subsystems/portfolio-snapshot.md) 璺?[portfolio-derivation](./subsystems/portfolio-derivation.md) 璺?[pit-snapshot](./subsystems/pit-snapshot.md) 璺?[reproducibility](./subsystems/reproducibility.md) 璺?[audit-log](./subsystems/audit-log.md) 璺?[reproducibility (sandbox)](./subsystems/reproducibility.md) 璺?[usage-attribution](./subsystems/usage-attribution.md) 璺?[agent-budget-routing](./subsystems/agent-budget-routing.md) 璺?[model-routing](./subsystems/model-routing.md) 璺?[team-roles](./subsystems/team-roles.md) 璺?[intraday](./subsystems/intraday.md) 璺?[symbol-profile](./subsystems/symbol-profile.md) 璺?[interface-fallback](./subsystems/interface-fallback.md) 璺?[validation-datasource](./subsystems/validation-datasource.md) 璺?[biying](./subsystems/biying.md) · [script-layout](./subsystems/script-layout.md) · [mcp](./subsystems/mcp.md)

### operations/

[crawl-policy](./operations/crawl-policy.md) 璺?[host-politeness](./operations/host-politeness.md) 璺?[probe-operations](./operations/probe-operations.md) 璺?[tier-policy](./operations/tier-policy.md) 璺?[secrets](./operations/secrets.md) 路 [daily-snapshot-ops](./operations/daily-snapshot-ops.md)
