#include "../video_policy.h"

namespace {
using s5video::DecodeSize;

constexpr bool RebindLease()
{
    s5video::SurfaceLease lease{11,11,0};
    lease.requested = 0;
    if (!lease.Holds(11) || lease.Holds(0)) return false;
    lease.binding = lease.requested = 22;
    lease.requested = 33; // another detach/attach during SetSurface
    if (!lease.Holds(11) || !lease.Holds(22) || !lease.Holds(33)) return false;
    lease.FinishBinding(true);
    if (lease.Holds(11) || !lease.Holds(22) || !lease.Holds(33)) return false;
    lease.binding = 33;
    lease.requested = 0;
    lease.FinishBinding(false);
    return lease.Holds(22) && !lease.Holds(33);
}
static_assert(RebindLease());

constexpr int HeightForWidth(int width, int64_t bound)
{
    return static_cast<int>(std::min<int64_t>(width <= 2160 ? 3840 : 2160, bound));
}
constexpr int WidthForHeight(int height, int64_t bound)
{
    return HeightForWidth(height, bound);
}
constexpr bool Supports4K(DecodeSize size)
{
    return (size.width <= 3840 && size.height <= 2160) ||
           (size.width <= 2160 && size.height <= 3840);
}
constexpr auto landscape = s5video::ChooseDecodeSize({3840,3840}, {}, s5video::kMultiPixelsPerDecoder,
    HeightForWidth, WidthForHeight, Supports4K);
constexpr auto portrait = s5video::ChooseDecodeSize({3840,3840}, {1600,2560}, s5video::kMultiPixelsPerDecoder,
    HeightForWidth, WidthForHeight, Supports4K);
static_assert(landscape.width == 3840 && landscape.height == 2160);
static_assert(portrait.width == 1600 && portrait.height == 2560);
static_assert(!Supports4K({4096,4096}));
static_assert(s5video::CanReserveUhd({3120,2080}, landscape, 90, 96));
static_assert(s5video::CanReserveUhd({2560,1600}, landscape, 60, 60));
static_assert(!s5video::CanReserveUhd({3120,2080}, landscape, 144, 96));
static_assert(!s5video::CanReserveUhd({3120,2080}, landscape, 0, 96));
static_assert(!s5video::CanReserveUhd({3120,2080}, {2560,1440}, 60, 96));
static_assert(!s5video::CanReserveUhd({2080,3120}, landscape, 60, 96));
static_assert(!s5video::CanReserveUhd({3840,2160}, landscape, 60, 96));
static_assert(!s5video::CanReserveUhd({5120,1440}, landscape, 60, 96));

constexpr auto wide = s5video::ChooseDecodeSize({5120,1440}, {}, s5video::kMultiPixelsPerDecoder,
    [](int, int64_t bound) { return static_cast<int>(std::min<int64_t>(1440, bound)); },
    [](int, int64_t bound) { return static_cast<int>(std::min<int64_t>(5120, bound)); },
    [](DecodeSize size) { return size.width <= 5120 && size.height <= 1440; });
static_assert(wide.width == 5120 && wide.height == 1440);
static_assert(s5video::FitsDecodeAllocation(landscape, wide));
static_assert(!s5video::FitsDecodeAllocation(landscape, {5120,2880}));

static_assert(!s5video::QueueFull(8, 512 * 1024, 2 * 1024 * 1024));
static_assert(!s5video::QueueFull(0, 0, s5video::kMaxAccessUnitBytes));
static_assert(s5video::QueueFull(1, 1, s5video::kMaxAccessUnitBytes));
static_assert(s5video::QueueFull(s5video::kQueueFrames, 0, 1));
}
