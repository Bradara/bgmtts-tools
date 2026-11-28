cmake_minimum_required(VERSION 3.20)
project(bgmtts_sapi LANGUAGES CXX RC)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
# static CRT: the DLL is loaded into arbitrary programs and must not depend on a VC++ redistributable
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")

add_library(bgmtts_sapi SHARED src/bgmtts_sapi.cpp src/bgmtts_sapi.def src/version.rc)
target_compile_definitions(bgmtts_sapi PRIVATE UNICODE _UNICODE)
target_compile_options(bgmtts_sapi PRIVATE /W4 /permissive- /utf-8 /EHsc)
target_link_libraries(bgmtts_sapi PRIVATE sapi ole32 advapi32 shell32)

# SAPI client used by the tests (windows/tools/test-sapi.ps1)
add_executable(sapi_test test/sapi_test.cpp)
target_compile_definitions(sapi_test PRIVATE UNICODE _UNICODE)
target_compile_options(sapi_test PRIVATE /W4 /permissive- /utf-8)
target_link_libraries(sapi_test PRIVATE sapi ole32)
