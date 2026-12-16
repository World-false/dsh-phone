"""Offline UI acceptance. Run only against an isolated DSH Web profile.
Usage: python3 tests/browser/dsh-web-smoke.py --qa-dir <disposable QA directory>
The QA directory contains workspace/, phone/, and probe-host.log with the boot URL.
Do not point this script at a real user's DSH profile. Chromium/Playwright are test-only.
"""
import argparse
import hashlib
import json
import re
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import TimeoutError as BrowserTimeout, expect, sync_playwright

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--qa-dir", type=Path, required=True)
parser.add_argument("--chromium", required=True)
parser.add_argument("--long-wait", action="store_true")
args = parser.parse_args()
qa = args.qa_dir.resolve()
url = re.search(r"dsh web: (http://[^\s]+)", (qa / "probe-host.log").read_text()).group(1)
parsed = urlsplit(url)
assert parsed.hostname in {"127.0.0.1", "localhost"}, "Refusing a non-loopback DSH host"
base = f"{parsed.scheme}://{parsed.netloc}"
artifact_dir = qa / "captures"
artifact_dir.mkdir(exist_ok=True)
passed = []
external_attempts = []
failures = []
requests = []
note_content = "仅用于本机验收的便签内容"
old_draft = "我的未发送演示草稿"
fixture_note_title = "迁移测试 · 保留便签"
fixture_track_title = "迁移测试 · 虚构曲目"


def check(name):
    passed.append(name)
    print(f"PASS {len(passed):02d} {name}", flush=True)


def close_host_setup(page):
    for _ in range(10):
        for text in ("继续", "关闭", "稍后", "完成", "知道了"):
            btn = page.get_by_role("button", name=text, exact=True).last
            if btn.is_visible() and btn.is_enabled():
                try:
                    btn.click(timeout=1200)
                except BrowserTimeout:  # setup dialogs can disappear as the host bootstraps
                    pass
                page.wait_for_timeout(420)
                break
        else:
            page.wait_for_timeout(300)
            if _ >= 4:
                return


def media_requests():
    return [entry for entry in requests if "/apps/hongguo/backend/proxy" in entry[0] or
            ("/apps/hongguo/permissions/check-or-prompt" in entry[0] and
             isinstance(entry[1], dict) and entry[1].get("permissionId") == "system.localBackend")]


def bounds(page):
    return page.locator(".dphp-panel[data-open=true]").evaluate("""e=>{
      const r=e.getBoundingClientRect();
      return {width:r.width,height:r.height,contained:r.left>=-.5&&r.top>=-.5&&r.right<=innerWidth+.5&&r.bottom<=innerHeight+.5}
    }""")


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path=args.chromium, args=[
        "--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking",
    ])
    ctx = browser.new_context(viewport={"width": 1440, "height": 1000}, locale="zh-CN",
                              reduced_motion="reduce", service_workers="block")
    ctx.grant_permissions(["clipboard-read", "clipboard-write"], origin=base)

    def local_request(route):
        target = urlsplit(route.request.url)
        if f"{target.scheme}://{target.netloc}" == base:
            route.continue_()
        else:
            external_attempts.append(target.hostname)
            route.abort()

    ctx.route("**/*", local_request)
    page = ctx.new_page()
    page.set_default_timeout(6000)
    page.on("pageerror", lambda err: failures.append(str(err)))

    def trace_request(req):
        try:
            body = req.post_data_json
        except Exception:
            body = None
        requests.append((urlsplit(req.url).path, body))

    page.on("request", trace_request)
    page.goto(url)
    close_host_setup(page)

    def phone_open():
        fab = page.get_by_role("button", name="打开小手机", exact=True)
        if fab.is_visible():
            fab.click()
        expect(page.locator(".dphp-panel[data-open=true]")).to_be_visible()

    def capture(name, only_phone=False):
        screen = page.locator(".dphp-panel[data-open=true]") if only_phone else page
        screen.screenshot(path=artifact_dir / f"{name}.png", animations="disabled")

    phone_open()
    shell = page.frame_locator(".dphp-iframe")
    desktop = shell.locator("#view-desktop")
    nb = shell.frame_locator('iframe[src*="/note-book/"]')
    mm = shell.frame_locator('iframe[src*="/music/"]')
    red = shell.frame_locator('iframe[src*="/hongguo/"]')
    launch_note = desktop.get_by_role("button", name="打开 便签", exact=True)
    launch_note.press("Enter")
    nb.locator("#btn-new-note").click()
    nb.locator("#note-title").fill("宿主验收便签")
    nb.locator("#note-content").fill(note_content)
    expect(nb.locator("#note-content")).to_have_value(note_content)
    check("真实插件圆按钮可启动，桌面便签可用 Enter 打开")

    before_requests = len(requests)
    nb.locator("#btn-fill-dsh").click()
    expect(nb.locator("#degrade-hint-text")).to_contain_text("请先打开一个 DSH 工作区")
    assert not any("/dsh/fillInput" in path for path, _ in requests[before_requests:])
    expect(nb.locator("#btn-copy-hint")).to_be_visible()
    capture("01-无工作区与复制", True)
    nb.locator("#btn-copy-hint").click()
    clip_prompt = shell.locator("dialog.perm-modal-backdrop[open]")
    if clip_prompt.count():
        clip_prompt.get_by_role("button", name="本次允许", exact=True).click()
    else:
        # 有的权限规则不需要确认；等可能到达的弹窗。
        page.wait_for_timeout(400)
        if clip_prompt.count():
            clip_prompt.get_by_role("button", name="本次允许", exact=True).click()
    expect(nb.get_by_text("已复制到系统剪贴板", exact=True)).to_be_visible()
    assert note_content in page.evaluate("navigator.clipboard.readText()")
    check("未选工作区先提示，没有发出填入请求；复制按钮真实写入演示剪贴板")

    shell.get_by_role("button", name="最小化", exact=True).click()
    page.get_by_role("button", name="选择工作区", exact=True).click()
    picker = page.get_by_role("dialog", name="选择工作区目录")
    expect(picker).to_be_visible()
    open_button = picker.get_by_role("button", name="打开", exact=True)
    print("Local folder picker button labels:", picker.get_by_role("button").all_text_contents(), flush=True)
    named = picker.get_by_role("button", name="workspace", exact=True)
    if named.count():
        named.last.click()
    if not open_button.is_enabled():
        field = picker.locator("input").last
        if field.count():
            field.fill(str(qa / "workspace"))
            field.press("Enter")
    open_button.click()
    close_host_setup(page)
    page.wait_for_timeout(600)
    composer = page.locator('[data-conversation-region="composer"] [contenteditable="true"]').last
    expect(composer).to_be_visible()
    phone_open()
    expect(nb.locator("#btn-fill-dsh")).to_be_visible()

    perm = shell.locator("dialog.perm-modal-backdrop[open]")
    conflict = page.locator("dialog.dphp-draft-dialog[open]")
    button = nb.locator("#btn-fill-dsh")

    def request_permission():
        button.click()
        expect(perm).to_be_visible()
        expect(perm.get_by_role("button", name="关闭", exact=True)).to_be_focused()
        return perm

    composer.fill(old_draft)
    request_permission()
    capture("02-小窗权限选择", True)
    page.keyboard.press("Shift+Tab")
    expect(perm.get_by_role("button", name="拒绝", exact=True)).to_be_focused()
    page.keyboard.press("Tab")
    expect(perm.get_by_role("button", name="关闭", exact=True)).to_be_focused()
    page.keyboard.press("Escape")
    expect(perm).to_have_count(0)
    expect(button).to_be_focused()
    expect(composer).to_have_text(old_draft)
    check("授权焦点进入弹窗，Tab/Shift+Tab 循环，Esc 取消且恢复焦点，草稿保持原样")

    request_permission()
    if args.long_wait:
        page.wait_for_timeout(31500)
        expect(perm).to_be_visible()
    perm.get_by_role("button", name="本次允许", exact=True).click()
    expect(conflict).to_be_visible()
    if args.long_wait:
        page.wait_for_timeout(8500)
        expect(conflict).to_be_visible()
    capture("03-真实草稿冲突")
    conflict.get_by_role("button", name="取消", exact=True).click()
    expect(composer).to_have_text(old_draft)
    check("已有草稿时允许后仍由用户决定，取消不改原草稿" + ("；授权实等 31.5 秒、草稿确认实等 8.5 秒" if args.long_wait else ""))

    request_permission().get_by_role("button", name="本次允许", exact=True).click()
    conflict.get_by_role("button", name="追加到末尾", exact=True).click()
    expect(composer).to_contain_text(old_draft)
    expect(composer).to_contain_text(note_content)
    check("选择追加，DSH 原文与新增便签都保留；前次单次授权不被复用")
    request_permission().get_by_role("button", name="本次允许", exact=True).click()
    conflict.get_by_role("button", name="替换原文字", exact=True).click()
    expect(composer).not_to_contain_text(old_draft)
    expect(composer).to_contain_text(note_content)
    assert not any("/dsh/sendMessage" in path for path, _ in requests)
    check("选择替换，仅修改 DSH 草稿，不调用发送功能")
    expect(button).not_to_have_attribute("aria-busy", "true")
    composer.click()
    composer.press("ControlOrMeta+a")
    composer.press("Backspace")
    expect(composer).to_have_text("")
    page.wait_for_timeout(250)
    request_permission().get_by_role("button", name="本次允许", exact=True).click()
    expect(button).not_to_have_attribute("aria-busy", "true")
    expect(composer).to_contain_text(note_content)
    expect(conflict).to_have_count(0)
    check("空草稿直接填入，不显示不必要的冲突确认")

    shell.locator("#dock-home").click()
    shell.locator(".mode-btn[data-mode=tablet]").click()
    page.wait_for_timeout(350)
    large = bounds(page)
    assert large["contained"] and large["width"] >= 896 and large["height"] >= 656, large
    vmax = shell.locator("#btn-window-max")
    vmax.click()
    expect(page.locator(".dphp-panel")).to_have_attribute("data-maximized", "true")
    vmax.click()
    expect(page.locator(".dphp-panel")).to_have_attribute("data-maximized", "false")
    for width, height in ((390, 430), (250, 317)):
        page.set_viewport_size({"width": width, "height": height})
        page.wait_for_timeout(420)
        current = bounds(page)
        assert current["contained"], current
        assert current["width"] <= width and current["height"] <= height, current
        for selector in ("#dock-home", "#dock-settings", "#btn-window-max"):
            assert shell.locator(selector).evaluate(
                "(e)=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&r.left>=0&&r.top>=0&&r.right<=innerWidth+1&&r.bottom<=innerHeight+1;}"
            ), (width, height, selector)
    capture("04-极窄视口不裁切")
    page.set_viewport_size({"width": 1440, "height": 1000})
    page.wait_for_timeout(350)
    restored = bounds(page)
    assert abs(restored["width"] - large["width"]) <= 2 and abs(restored["height"] - large["height"]) <= 2, (large, restored)
    check("最大化后还原再缩至 390×430 和 250×317 不裁切，放大视口后恢复原尺寸")

    desktop.get_by_role("button", name="打开 红果", exact=True).press("Space")
    expect(red.get_by_role("button", name="加载在线短剧")).to_be_visible()
    before_red = len(media_requests())
    assert before_red == 0, media_requests()
    red.get_by_role("button", name="观看历史", exact=True).click()
    red.get_by_role("button", name="关闭", exact=True).click()
    red.get_by_role("searchbox").fill("纯本地演示")
    page.wait_for_timeout(650)
    assert len(media_requests()) == before_red
    expect(red.get_by_text("按回车或点击搜索按钮开始。", exact=True)).to_be_visible()
    red.get_by_role("searchbox").fill("")
    red.get_by_role("button", name="加载在线短剧").click()
    expect(perm).to_contain_text("本地后台")
    capture("05-主动加载才询问", True)
    perm.get_by_role("button", name="拒绝", exact=True).click()
    expect(red.get_by_text(re.compile("需要先授权"))).to_be_visible()
    assert not any("/apps/hongguo/backend/proxy" in path for path, _ in requests)
    check("红果进入、看历史、输入搜索词不申请本地后台；主动加载才询问，拒绝后没有访问片源")

    shell.locator("#dock-home").click()
    desktop.get_by_role("button", name="打开 音乐", exact=True).click()
    expect(mm.get_by_role("button", name="收藏歌曲", exact=True)).to_be_visible()
    shell.locator("#dock-home").click()
    launch_note.click()
    expect(nb.locator("#note-content")).to_be_visible()
    nb.locator("#note-content").fill(note_content + "｜迁移前保存的编辑")
    fixture_dir = qa / "legacy-fixture"
    fixture_dir.mkdir(exist_ok=True)
    files = {
        "notes.json": {"notes": [{"id":"qa-old-note","title":fixture_note_title,"content":"模拟旧便签，原件未动。"}]},
        "music-playlist.json": {"playlist":[{"id":"qa-old-song","title":fixture_track_title,"sourceType":"legacy","artist":"测试"}]},
    }
    initial_hashes = {}
    for name, content in files.items():
        file = fixture_dir / name
        file.write_text(json.dumps(content, ensure_ascii=False), encoding="utf-8")
        initial_hashes[name] = hashlib.sha256(file.read_bytes()).hexdigest()

    shell.locator("#dock-settings").click()
    shell.get_by_placeholder(re.compile("输入老插件数据目录路径")).fill(str(fixture_dir))
    shell.get_by_role("button", name="只读扫描预览").click()
    expect(shell.get_by_text(re.compile("共 2 个文件"))).to_be_visible()
    shell.get_by_role("button", name="确认只读复制并迁移选中项").click()
    expect(shell.get_by_text(re.compile("成功 2 项，跳过 0 项，失败 0 项"))).to_be_visible()
    assert shell.locator('iframe[src*="/note-book/"]').count() == 0
    assert shell.locator('iframe[src*="/music/"]').count() == 0
    assert shell.locator('iframe[src*="/hongguo/"]').count() == 1
    capture("06-只关闭便签与音乐并校验", True)
    shell.locator("#dock-home").click()
    launch_note.click()
    nb.get_by_text(fixture_note_title, exact=True).click()
    expect(nb.locator("#note-content")).to_have_value("模拟旧便签，原件未动。")
    if nb.get_by_role("button", name="返回便签列表").is_visible():
        nb.get_by_role("button", name="返回便签列表").click()
    nb.get_by_text("宿主验收便签", exact=True).click()
    expect(nb.locator("#note-content")).to_have_value(note_content + "｜迁移前保存的编辑")
    nb.locator("#note-content").fill(note_content + "｜迁移后再编辑仍保留旧便签")
    page.wait_for_timeout(700)
    data = json.loads((qa / "phone/storage/note-book/kv.json").read_text())
    assert set(["宿主验收便签", fixture_note_title]).issubset({note["title"] for note in data["notes_v1"]["notes"]})
    assert any(note["content"].endswith("迁移后再编辑仍保留旧便签") for note in data["notes_v1"]["notes"])
    check("运行中的便签先保存并退出；旧便签可见，迁移前编辑和迁移后编辑均留存")

    shell.locator("#dock-home").click()
    desktop.get_by_role("button", name="打开 音乐", exact=True).click()
    mm.get_by_role("button", name="曲库", exact=True).click()
    mm.get_by_role("button", name="我的收藏", exact=True).click()
    expect(mm.get_by_text(fixture_track_title, exact=True)).to_be_visible()
    mm.get_by_role("button", name="播放", exact=True).click()
    mm.locator("#btn-play").click()
    assert mm.locator("audio").evaluate("(e)=>!e.paused && e.duration>0"), "内置曲未开始播放"
    mm.get_by_role("button", name="收藏歌曲", exact=True).click()
    page.wait_for_timeout(650)
    current = json.loads((qa / "phone/storage/music/kv.json").read_text())
    fav = current["music_prefs_v2"]["favorites"]
    assert any(row["id"] == "qa-old-song" for row in fav) and len(fav) >= 2
    assert {name: hashlib.sha256((fixture_dir / name).read_bytes()).hexdigest() for name in files} == initial_hashes
    check("音乐迁入后可查到原收藏并可收藏本地样曲，便签和音乐原件的 SHA-256 不变")
    assert not failures, failures
    assert not external_attempts, external_attempts
    check("全过程没有未捕获浏览器异常，没有对外部域名发起请求")
    ctx.close()
    browser.close()

(qa / "browser-summary.json").write_text(json.dumps(passed, ensure_ascii=False, indent=2), encoding="utf-8")
