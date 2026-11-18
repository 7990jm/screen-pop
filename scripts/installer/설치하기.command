#!/bin/bash
# Screen Pop 설치 도우미.
# 이 앱은 애플에 등록(서명·공증)되지 않아서, 메신저나 인터넷으로 받으면
# macOS가 "손상되었다"고 표시하고 열지 않는다. 이 도우미는 앱을 응용
# 프로그램 폴더로 복사하고 그 표시를 지운 다음 앱을 연다.
set -e
here="$(cd "$(dirname "$0")" && pwd)"
app="$here/Screen Pop.app"
dest="/Applications/Screen Pop.app"

echo "Screen Pop을 설치합니다."
if [ ! -d "$app" ]; then
  echo "같은 폴더에서 Screen Pop.app을 찾지 못했습니다. 디스크 이미지 안에서 실행해 주세요."
  read -r -p "엔터를 누르면 닫습니다." _
  exit 1
fi
pkill -x screen-pop 2>/dev/null || true
rm -rf "$dest"
cp -R "$app" "$dest"
xattr -cr "$dest"
echo "설치했습니다: $dest"
open "$dest"
echo "메뉴바(화면 오른쪽 위)에 캔 아이콘이 생깁니다. 이 창은 닫아도 됩니다."
