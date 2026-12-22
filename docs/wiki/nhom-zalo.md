# Quyết định về nhóm Zalo

Nguồn: issue #2, #16; PR #30; `docs/adr/0007-owner-only-groups-without-clearance.md`; `docs/research/group-context.md`.

## Quyết định của anh Tuấn

- 2026-12-18: không áp dụng duyệt nguồn cho cả nhóm. Ghi trong ADR 0007 (`hoangvantuan/enconvo-zalo-bot@e89225d`).
- 2026-12-18: không có bật/tắt theo nhóm. Muốn dừng bot ở một nhóm thì xoá bot khỏi nhóm đó (`@5914bdc`).
- 2026-12-18: kiểm tra bằng bot thử riêng, cài bản dev `zalo_bot_dev`, Agent Heiji, nhập token qua terminal.
- 2026-12-22: không thử cách trích dẫn tin để lấy thêm ngữ cảnh nhóm; không cần kiểm tra thật "người khác nhắc bot".
- 2026-12-22: giữ lại `zalo_bot_dev` và bot thử để dùng cho #29 và #31.

## Phát hiện

- 2026-12-18: payload nhóm thật của Zalo không có trường mention hay reply. Kiểm tra cũ dựa vào trường tự đặt nên chặn mọi tin nhóm (mock drift). Sửa ở `@5ac46c1`.
- 2026-12-18: bộ kiểm webhook bỏ tin khi `reply_to_message` có dạng lạ. Sửa ở `@699e99d`.
- 2026-12-18: Zalo chỉ gửi cho bot tin nhắc bot hoặc trả lời bot, không có API đọc lịch sử. Tin nhóm không nhắc bot không bao giờ tới plugin. Teams bot đọc được nhờ RSC và Graph, Zalo không có tương đương.

## Kết quả

- 2026-12-22: kiểm tra thật đạt: chủ bot nhắc bot trong nhóm thì bot trả lời; xoá bot khỏi nhóm thì chat riêng vẫn chạy (bộ đếm 5 nhận / 5 gửi).
- 2026-12-22: PR #30 gộp vào `main` (`@49c186a`); đóng #16 và #2. CI lần đầu đỏ vì bài test PDF chập chờn, chạy lại thì xanh; mở #31.
