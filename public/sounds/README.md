# 소리 파일

앱은 `이름-번호.mp3` 묶음에서 매번 하나를 무작위로 골라 재생한다(같은 것을 연달아 쓰지 않는다).
파일이 없으면 그 소리는 합성음으로 대신한다. 파일을 바꾸려면 같은 이름으로 덮어쓰면 되고,
개수를 바꾸려면 `src/audio/AudioBus.ts`의 `CLIPS`도 고친다. 번호가 없는 파일(`pour.mp3` 등)은 반복 재생용이다.

| 파일 | 쓰이는 곳 | 출처 |
|---|---|---|
| `open-1…2` | 캔을 딸 때 | Freesound 61392 (gleepglop), 504140 (Mateusz_Chenc) |
| `burst-1` | 캔이 터질 때 | Higgsfield(Mirelo)로 생성 |
| `shake-1…5` | 음료가 든 캔이 흔들릴 때마다 (안에서 찰랑) | Freesound 573136 (fleurescence) 2개, 842642 (BorzSounds) 3개 |
| `clink-1…6` | 캔이 다른 캔에 부딪힐 때 | Freesound 847032 (Frontmusic) |
| `knock-1…2` | 캔이 바닥·벽·창에 부딪힐 때 | Freesound 494586 (RowanT.Films), 844035 (Mihacappy) |
| `bin-1…3` | 찌그러진 캔을 버릴 때 | Freesound 844035 (Mihacappy) |
| `crush-short-1…6`, `crush-long-1…5` | 찌그러뜨릴 때: 한 칸씩은 short, 완전히 납작해질 때는 long | 직접 녹음 |
| `pour.mp3` | 캔에서 음료가 나오는 동안 반복 | Freesound 241881 (rafael45) |
| `patter.mp3` | 줄기가 바닥이나 고인 물에 떨어지는 동안 반복 | Freesound 173930 (JohnsonBrandEditing) |
| `slosh.mp3` | 고인 물이 움직이는 동안 반복 | Higgsfield(Mirelo)로 생성 |
| `fizz.mp3` | 갓 부은 음료의 탄산, 작게 반복 | Higgsfield(Mirelo)로 생성 |
| `splash-small-1…3` | 물이 조금 떨어질 때 | Freesound 683102 (florianreichelt), 50623 (vibe_crc) 2개 |
| `splash-mid-1…3` | 물이 꽤 떨어지거나 캔이 물에 빠질 때 | Freesound 404829 (nilbul), 50623 (vibe_crc), 398032 (swordofkings128) |
| `splash-big-1…2` | 물이 왕창 떨어질 때 | Freesound 442773 (qubodup), 9508 (petenice) |
| `drain.mp3` | 배수구로 물이 빠지는 동안 반복 | Freesound 184304 (swiftoid) |
| `gurgle-1…2` | 물이 다 빠졌을 때 한 번 | Freesound 529300 (brittmosel), 80932 (nigelcoop) |

Freesound 소리는 모두 CC0(퍼블릭 도메인, 출처 표기 의무 없음)로 올라온 것이다. 주소는
`https://freesound.org/s/<번호>/`. 미리듣기 파일(mp3)을 받아 소리 하나씩 잘라 내고 크기를 맞췄다.

직접 녹음한 찌그러뜨리는 소리는 원본 `캔 찌그러.m4a`에서 험(120Hz·144Hz)과 230Hz 아래 저음을
걸러내고 소리 하나씩 잘라 낸 것이다.

쓰지 않은 후보까지 전부 들어 보려면 `docs/sound-audition.html`을 연다.
