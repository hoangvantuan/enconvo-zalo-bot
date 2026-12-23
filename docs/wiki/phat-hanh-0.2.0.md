# Phát hành 0.2.0 và sự cố sau cập nhật (2026-12-23)

## Phát hành

- 2026-12-23: PR #34 (`chore(release): 0.2.0`) gộp vào `main` (`hoangvantuan/enconvo-zalo-bot@c535546`). Workflow phát hành tạo GitHub Release `v0.2.0` kèm `zalo_bot-0.2.0.zip` và đẩy nhánh `dist`.
- EA cập nhật plugin trên máy anh Tuấn bằng `enconvo plugin update zalo_bot` (0.1.1 → 0.2.0), gỡ `zalo_bot_dev` và dữ liệu bot thử.

## Sự cố 1 — bot ngừng nhận tin sau cập nhật (#35)

- Hiện tượng: sau cập nhật, `status` báo `polling.running: false`, dù chủ bot, token và `intakeMode: polling` còn nguyên. EA bật lại bằng tay bằng `polling/start`.
- Nguyên nhân (đọc code, 2026-12-23): `getZaloBotPluginRuntime` (`src/plugin/runtime.ts`) thấy bundle trên đĩa đổi thì đóng runtime cũ (dừng nhận tin) rồi dựng runtime mới mà không khôi phục nhận tin. Lần gọi route đầu tiên sau cập nhật (ví dụ `status`) gây ra việc này. Hook `onApiServerStarted` chỉ chạy khi máy chủ Local API khởi động, không chạy khi cập nhật plugin.
- Hướng sửa: sau khi thay runtime, gọi cùng phép khôi phục mà hook khởi động dùng (`restorePollingOnStartup`); lỗi khôi phục không làm hỏng lần gọi route. Nhánh `fix/35-restore-polling-after-update`.
- Kiểm tra thật: chỉ làm được khi cập nhật từ bản có bản sửa trở lên, vì đoạn thay runtime chạy bằng code của bản mới.

## Sự cố 2 — bot chính im lặng vì chưa chọn Agent

- Hiện tượng: anh Tuấn nhắn bot chính, không có trả lời. Nhật ký ghi `conversation_blocked` với mã `standard_unavailable`.
- Nguyên nhân: từ 0.2.0 mỗi bot phải chọn một Agent; bot chính chưa chọn.
- Xử lý: EA chọn tạm Kaito Kid (`agent|main`), bot trả lời được một tin. Theo yêu cầu của anh Tuấn, EA đổi sang Heiji (`agent|eHoBNKsclTRsAfDOcSAJ`) và thử đường gọi Agent bằng một phiên chat tạm (đã xoá).
- Câu lỗi "not a turn command" anh Tuấn thấy: EA không tìm ra nguồn trong code plugin hay nhật ký Enconvo; anh Tuấn chốt bỏ qua.

## Phát hành 0.2.1 — kiểm tra thật bản sửa #35

- 2026-12-23: PR #36 (bản sửa #35) gộp vào `main` (`hoangvantuan/enconvo-zalo-bot@89fb5bc`); PR #37 phát hành 0.2.1 (`@67a0543`), GitHub Release `v0.2.1` có `zalo_bot-0.2.1.zip`.
- EA chạy `enconvo plugin update zalo_bot` (0.2.0 → 0.2.1) rồi gọi `status` ngay: `polling.running: true`, `processedUpdates: 0` (runtime mới đã thay), nhật ký có `polling_restored`. Không cần `polling/start` bằng tay.
- Cùng lúc thấy Heiji đã trả lời thật trên Zalo (số tin đã gửi lên 2, tin cuối sau lúc gắn Heiji).
