#pragma once

struct app_key {
    __u64 inode;
    __u32 device;
    __u32 padding;
};

struct app_usage {
    __u64 rx;
    __u64 tx;
    char name[64];
};
