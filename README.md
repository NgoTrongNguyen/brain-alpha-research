# BRAIN Alpha Research

Ứng dụng chạy cục bộ để nghiên cứu Alpha trên WorldQuant BRAIN. Luồng tạo công thức Fast Expression, lưu kết quả mô phỏng và có thể nộp Alpha sau khi BRAIN xác nhận các tiêu chí. Dashboard và bot Telegram dùng chung một phiên nghiên cứu.

## Chạy trên Windows

Cần Node.js 24 trở lên, PowerShell và tài khoản WorldQuant BRAIN có quyền sử dụng API.

~~~powershell
.\start-remote.ps1 -Background
~~~

Lệnh mở dashboard tại [localhost:8767](http://127.0.0.1:8767). Đăng nhập bằng email và mật khẩu BRAIN. Để điều khiển hoặc nhận thông báo qua Telegram, điền thêm token của bot và Chat ID của chat riêng trong cùng màn hình. Bạn có thể chỉnh các thông tin này trong **Cài đặt**.

Khi Telegram đã được kết nối, nhắn `/help` cho bot để xem các lệnh. Ví dụ, `/run 2 top3000` tìm hai Alpha đạt chuẩn, `/batch 5 top1000 parallel=2` chạy một đợt tối đa năm mô phỏng mới, và `/status` xem tiến độ. Thêm `submit` vào lệnh để bật tự nộp. Máy chạy dashboard cần bật và có mạng để nhận lệnh.

Trong **Độ phức tạp công thức**, chế độ mặc định **Tự động** luân phiên theo từng mô phỏng giữa Gọn (tối đa 24 operator), Cân bằng (25–48) và Sâu (49–64). Luồng thử nhóm tiếp theo khi một nhóm thiếu ứng viên. Vị trí luân phiên được lưu theo Universe. Bạn có thể chọn chế độ cố định trên web hoặc thêm `ops=compact`, `ops=balanced`, `ops=deep` vào lệnh Telegram.

## Dòng lệnh

~~~powershell
node research.mjs plan --universe TOP3000 --limit 3
.\start-research.ps1 -Target 1
node research.mjs benchmark --universe TOP3000
npm test
~~~

Kết quả nghiên cứu cục bộ nằm trong thư mục `.research/`. Mật khẩu BRAIN và token Telegram đã lưu qua dashboard được Windows mã hóa và lưu trong hồ sơ người dùng trên máy.
