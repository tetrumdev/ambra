@echo off
cd /d C:\Users\ewph\Documents\ambra\server
set AMBRA_ALLOW_LAN_HTTP=1
set AMBRA_AUTO_APPROVE_LAN_PAIRING=1
cargo run -- serve --tray

