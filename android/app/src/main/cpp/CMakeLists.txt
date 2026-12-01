cmake_minimum_required(VERSION 3.18.1)

project("nexaid_node_bridge")

add_library(
    nexaid-node-bridge
    SHARED
    node-bridge.cpp
)

set(LIBNODE_ROOT "${CMAKE_SOURCE_DIR}/../../../libs/libnode")

include_directories("${LIBNODE_ROOT}/include/node")

add_library(libnode SHARED IMPORTED)
set_target_properties(
    libnode
    PROPERTIES
    IMPORTED_LOCATION
    "${LIBNODE_ROOT}/bin/${ANDROID_ABI}/libnode.so"
)

find_library(log-lib log)

target_link_libraries(
    nexaid-node-bridge
    libnode
    ${log-lib}
)
