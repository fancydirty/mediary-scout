-- Mediary Cinema. Only app-signed code, system CJK fallback, bundled OFL Geist
-- and vector paths. The local server and the file system belong to Electron.
local mp = require "mp"
local utils = require "mp.utils"
local assdraw = require "mp.assdraw"
local fmt, min, max, floor = string.format, math.min, math.max, math.floor
local script = mp.get_script_name()
local hud = mp.create_osd_overlay("ass-events")
local shade = mp.create_osd_overlay("ass-events")
hud.z, shade.z = 101, 100
local W, H, scale = 1188, 622, 1
local scene, props, hitboxes, menu, drag, press, hover = nil, {}, {}, nil, nil, nil, nil
local pending, confirmation, notice, requestNo, offsets = nil, nil, nil, 0, {}
local switchSubDelay, rollbackSubDelay, pendingSubDelay, prevEpisodeKey, awaitingSubCommit, startResetDone, fileLoadedSeen = nil, nil, nil, nil, false, false, false
local pendingById, completedRequests = {}, {}
local seasonList, episodesBySeason, episodeIndexBySeason = {}, {}, {}
local visible, opacity, lastFrame, fadeStart, baseSub = false, 1, 0, nil, nil
local tick, hideTimer, telemetryTimer, noticeTimer, lastShade
local invalidate, wake, render, setMenu, act, mouse, bindMouse, setNotice, applyBuffering
local active, stopped = false, false
local white, muted, green, ink = "F6FCF9", "ADBFBA", "62F6AB", "0B1512"
local brandColors = {
    ["115 网盘"] = "316CFF", ["夸克网盘"] = "6E56F5",
    ["123 云盘"] = "1EB874", ["UC 网盘"] = "0FA8B8",
    ["天翼云盘"] = "E54352", ["光鸭云盘"] = "F29B1D", ["PikPak 网盘"] = "306EFF",
}
local speeds = {0.75, 1, 1.25, 1.5, 1.75, 2}
local labels = {episode="选集", edition="版本", sub="字幕", audio="音轨", speed="倍速",
    confirm="版本", recovery="播放提示", stats="播放信息", keys="快捷键"}
local chinese = ({darwin="Hiragino Sans GB", windows="Microsoft YaHei", win32="Microsoft YaHei"})[mp.get_property("platform")] or "sans-serif"
local function clamp(n, lo, hi) return max(lo, min(hi, n)) end
local function approxWidth(s, size)
    local total = 0
    for c in tostring(s or ""):gmatch("[%z\1-\127\194-\244][\128-\191]*") do
        total = total + size * (#c > 2 and 1.02 or c == " " and .32 or .62)
    end
    return total
end
local function stop(timer) if timer then timer:kill() end end
local function current(list, id)
    for _, row in ipairs(list) do if row.choiceId == id then return row end end
end
local function clock(t)
    local n = max(0, floor(t or 0))
    if n >= 3600 then return fmt("%d:%02d:%02d", floor(n/3600), floor(n/60)%60, n%60) end
    return fmt("%02d:%02d", floor(n/60), n%60)
end
local function speedLabel(n) return fmt("%.3g×", n or 1) end
local function delayLabel(n) return n == 0 and "0.0 s" or fmt("%+.1f s", n) end
local function roundDelay(n)
    local r = clamp(floor((n or 0) * 10 + .5) / 10, -180, 180)
    return r == 0 and 0 or r
end
local function episodeKey(sel)
    if type(sel) ~= "table" then return nil end
    return tostring(sel.movie and "m" or "t") .. "\0" .. tostring(sel.title or "") .. "\0" .. tostring(sel.episode or "")
end
local function commitPendingSubDelay()
    awaitingSubCommit = false
    if pendingSubDelay == nil then return end
    local sid = tonumber(props.sid)
    if sid and offsets[sid] == nil then
        offsets[sid] = pendingSubDelay
    end
    pendingSubDelay = nil
end
local function syncSid(value)
    local id=tonumber(value)
    if id then
        local nextDelay=offsets[id]
        if nextDelay==nil then
            nextDelay=pendingSubDelay~=nil and pendingSubDelay or 0
        end
        props.sid=id
        props["sub-delay"]=nextDelay
        mp.set_property_number("sub-delay",nextDelay)
    elseif pendingSubDelay==nil then
        props.sid=false
        props["sub-delay"]=0
        mp.set_property_number("sub-delay",0)
    end
end

-- The same final boundary protects every string, including decoder metadata.
-- Never interpolate a file/track label into a tag, path or command string.
local function clean(s)
    return tostring(s or ""):gsub("[%z\1-\31\127]", " "):gsub("\194[\128-\159]", " ")
        :gsub("\216\156", ""):gsub("\226\128[\142\143\168-\174]", ""):gsub("\226\129[\166-\175]", "")
        :gsub("\\", "＼"):gsub("{", "｛"):gsub("}", "｝")
end
local function fit(s, width, size)
    local used, keep = 0, 0
    for c in s:gmatch("[%z\1-\127\194-\244][\128-\191]*") do
        local w = size * (#c > 2 and 1.02 or c == " " and .32 or .64)
        if used + w > width then return s:sub(1, keep) .. "…" end
        used = used + w
        if used < width - size then keep = keep + #c end
    end
    return s
end

local buf, colors = {}, {}
local function color(hex)
    if not colors[hex] then colors[hex] = "&H" .. hex:sub(5,6) .. hex:sub(3,4) .. hex:sub(1,2) .. "&" end
    return colors[hex]
end
local function alpha(a) return fmt("&H%02X&", floor(255 * (1 - clamp(opacity * (a or 1), 0, 1)) + .5)) end
local function text(x, y, s, size, fg, bold, align, maxw, a)
    s = clean(s)
    if maxw then s = fit(s, maxw, size) end
    if s == "" then return end
    local cjk = s:find("[\227-\239]") ~= nil
    buf[#buf+1] = fmt("{\\an%d\\pos(%.2f,%.2f)\\q2\\fn%s\\fs%.1f\\b%d\\bord0\\shad0\\1c%s\\alpha%s}%s",
        align or 4, x, y, cjk and chinese or "Geist", size * (cjk and 1.25 or 1.29), bold and 1 or 0,
        color(fg or white), alpha(a), s)
end
local function paint(shape, fg, a, blur)
    if shape == "" then return end
    buf[#buf+1] = fmt("{\\an7\\pos(0,0)\\bord0\\shad0\\blur%.1f\\1c%s\\alpha%s}%s",
        blur or 0, color(fg), alpha(a), shape)
end
local function box(x,y,w,h,r,fg,a,blur)
    if w <= 0 or h <= 0 then return end
    local d = assdraw.ass_new()
    d:draw_start()
    if r > 0 then d:round_rect_cw(x,y,x+w,y+h,min(w/2,h/2,r))
    else d:rect_cw(x,y,x+w,y+h) end
    d:draw_stop()
    paint(d.text,fg,a,blur)
end
local function dot(x,y,r,fg,a,blur) box(x-r,y-r,2*r,2*r,r,fg,a,blur) end
local function outline(x,y,w,h,r,fg,a,thickness)
    local d, t = assdraw.ass_new(), thickness or 1
    d:draw_start()
    d:round_rect_cw(x,y,x+w,y+h,r)
    d:round_rect_ccw(x+t,y+t,x+w-t,y+h-t,max(r-t,0))
    d:draw_stop()
    paint(d.text,fg,a)
end
local function polygon(x, y, xy, fg)
    local d = assdraw.ass_new()
    d:draw_start()
    d:move_to(x+xy[1],y+xy[2])
    for i=3,#xy,2 do d:line_to(x+xy[i],y+xy[i+1]) end
    d:draw_stop()
    paint(d.text,fg)
end
-- Rounded line joins and caps without any dependency on symbol fonts.
local function stroke(x,y,points,fg,width)
    local d, r = assdraw.ass_new(), (width or 1.55)/2
    d:draw_start()
    for i=1,#points,2 do
        local px, py = x+points[i], y+points[i+1]
        if i > 1 then
            local qx, qy = x+points[i-2], y+points[i-1]
            local dx, dy = px-qx, py-qy
            local k = r / max(.001, math.sqrt(dx*dx + dy*dy))
            dx, dy = -dy*k, dx*k
            d:move_to(qx-dx,qy-dy); d:line_to(px-dx,py-dy)
            d:line_to(px+dx,py+dy); d:line_to(qx+dx,qy+dy)
        end
        d:round_rect_cw(px-r, py-r, px+r, py+r, r)
    end
    d:draw_stop()
    paint(d.text,fg)
end
local function arc(x,y,r,from,to,fg,width)
    local pts = {}
    for i=0,22 do
        local angle = math.rad(from+(to-from)*i/22)
        pts[#pts+1] = math.cos(angle)*r
        pts[#pts+1] = math.sin(angle)*r
    end
    stroke(x,y,pts,fg,width)
end
local function icon(name,x,y,fg)
    local function line(p,t) stroke(x,y,p,fg,t) end
    if name=="play" then
        local d = assdraw.ass_new()
        d:draw_start(); d:move_to(x-6,y-8)
        d:bezier_curve(x-6,y-10.5,x-4,y-11,x-2,y-10)
        d:line_to(x+10,y-2.6); d:bezier_curve(x+12.5,y-1,x+12.5,y+1,x+10,y+2.6)
        d:line_to(x-2,y+10); d:bezier_curve(x-4,y+11,x-6,y+10.5,x-6,y+8)
        d:draw_stop(); paint(d.text,fg)
    elseif name=="pause" then
        for _,i in ipairs({-7,2}) do box(x+i,y-9,5,18,1.7,fg) end
    elseif name=="back" or name=="forward" or name=="replay" then
        local dir = name=="forward" and 1 or -1
        arc(x,y,10,-90+dir*62,-90-dir*267,fg,1.9)
        line({dir*4,-4.5,dir*9,-5,dir*9,-10.5},1.8)
        if name~="replay" then text(x,y+1,"10",8.5,fg,true,5) end
    elseif name=="next" then
        polygon(x,y,{-8,-8,4.5,0,-8,8},fg); line({8,-7,8,7},2)
    elseif name=="mute" or name=="volume" then
        line({-8,-2.4,-5,-2.4,-1,-6,-1,6,-5,2.4,-8,2.4,-8,-2.4},1.4)
        if name=="mute" then line({3,-3,9,3}); line({3,3,9,-3})
        else arc(x-1,y,5,-38,38,fg,1.45); arc(x-1,y,9,-40,40,fg,1.45) end
    elseif name=="episode" then
        line({-7,-5,7,-5}); line({-7,0,0,0}); line({-7,5,-2,5})
        line({3,0,8,3,3,6,3,0},1.25)
    elseif name=="edition" then
        line({-8,-3.5,0,-7.5,8,-3.5,0,.5,-8,-3.5},1.35)
        line({-8,0,0,4,8,0},1.35); line({-8,3.5,0,7.5,8,3.5},1.35)
    elseif name=="sub" or name=="keys" then
        outline(x-8,y-6,16,12,2,fg,1,1.35)
        if name=="keys" then
            for i=-5,5,2.5 do for j=-3,0,3 do dot(x+i,y+j,.7,fg) end end
            line({-3,3,3,3},1)
        else
            line({-5,-1,-3,-1},1.2); line({0,-1,5,-1},1.2)
            line({-5,2,0,2},1.2); line({3,2,5,2},1.2)
        end
    elseif name=="audio" then
        for i,h in ipairs({1.5,4.5,7,3.2,6,2}) do
            local dx = (i-3.5)*3
            line({dx,-h,dx,h},1.35)
        end
    elseif name=="speed" then line({-8,0,-5,0,-2,-7,2,8,5,0,8,0},1.5)
    elseif name=="full" then
        for _,dx in ipairs({-1,1}) do for _,dy in ipairs({-1,1}) do
            local a,b = 7,3.5
            if props.fullscreen then a,b=b,a end
            line({dx*b,dy*a,dx*a,dy*a,dx*a,dy*b},1.4)
        end end
    elseif name=="close" then line({-4.5,-4.5,4.5,4.5}); line({4.5,-4.5,-4.5,4.5})
    elseif name=="check" then line({-5,0,-1.5,3.5,5.5,-4})
    elseif name=="smallplay" then line({-4,-5,4,0,-4,5,-4,-5},1.2)
    elseif name=="signal" then
        for i=0,3 do box(x-7+i*4,y+6-(i+1)*3,2,(i+1)*3,.6,fg) end
    end
end

-- Pure vector ASS geometric brand badges (derived from apps/web/public/brands/*.svg).
-- Zero single-Chinese-character placeholders ("夸"/"翼"/"鸭"/"盘").
local function brand(x,y,ed,r)
    local name = ed and ed.brand or ""
    local bg = brandColors[name] or "2B7462"
    local center = name == "PikPak 网盘" and 21 or 16
    local s = r / center
    local function px(vx) return x + (vx - center) * s end
    local function py(vy) return y + (vy - center) * s end
    local function vstroke(pts, fg, w, a)
        local scaled = {}
        for i=1,#pts,2 do
            scaled[i] = (pts[i] - center) * s
            scaled[i+1] = (pts[i+1] - center) * s
        end
        local d, half = assdraw.ass_new(), max(.65, (w or 2) * s / 2)
        d:draw_start()
        for i=1,#scaled,2 do
            local sx, sy = x+scaled[i], y+scaled[i+1]
            if i > 1 then
                local qx, qy = x+scaled[i-2], y+scaled[i-1]
                local dx, dy = sx-qx, sy-qy
                local k = half / max(.001, math.sqrt(dx*dx + dy*dy))
                dx, dy = -dy*k, dx*k
                d:move_to(qx-dx,qy-dy); d:line_to(sx-dx,sy-dy)
                d:line_to(sx+dx,sy+dy); d:line_to(qx+dx,qy+dy)
            end
            d:round_rect_cw(sx-half, sy-half, sx+half, sy+half, half)
        end
        d:draw_stop()
        paint(d.text, fg or white, a or 1)
    end
    local function varc(cx, cy, rad, fromDeg, toDeg, fg, w, a)
        local pts = {}
        for i=0,20 do
            local ang = math.rad(fromDeg + (toDeg - fromDeg) * i / 20)
            pts[#pts+1] = cx + math.cos(ang) * rad
            pts[#pts+1] = cy + math.sin(ang) * rad
        end
        vstroke(pts, fg or white, w or 2, a or 1)
    end

    if name == "PikPak 网盘" then
        -- Direct path conversion from /brands/pikpak.svg (42 x 42).
        box(x-r,y-r,2*r,2*r,8.85932*s,bg)
        local d = assdraw.ass_new()
        d:draw_start()
        d:move_to(px(23.5422),py(12.3999))
        d:bezier_curve(px(23.1909),py(12.3555),px(22.8924),py(12.1218),px(22.7648),py(11.7915))
        d:line_to(px(21.6989),py(9.03169))
        d:bezier_curve(px(21.6115),py(8.80532),px(21.7972),py(8.56754),px(22.038),py(8.59751))
        d:line_to(px(33.237),py(9.99142))
        d:bezier_curve(px(33.8082),py(10.0625),px(34.2976),py(10.4341),px(34.5196),py(10.9652))
        d:line_to(px(35.7656),py(13.9468))
        d:line_to(px(23.5422),py(12.3999))
        d:move_to(px(18.4812),py(12.3999))
        d:bezier_curve(px(18.8325),py(12.3555),px(19.1311),py(12.1218),px(19.2587),py(11.7915))
        d:line_to(px(20.3245),py(9.03169))
        d:bezier_curve(px(20.4119),py(8.80532),px(20.2262),py(8.56754),px(19.9854),py(8.59751))
        d:line_to(px(8.78646),py(9.99142))
        d:bezier_curve(px(8.21522),py(10.0625),px(7.72582),py(10.4341),px(7.50385),py(10.9652))
        d:line_to(px(6.25781),py(13.9468))
        d:line_to(px(11.3192),py(13.3063))
        d:line_to(px(18.4812),py(12.3999))
        d:move_to(px(6.23438),py(13.9453))
        d:line_to(px(35.7656),py(13.9453))
        d:line_to(px(35.7656),py(30.186))
        d:bezier_curve(px(35.7656),py(31.9982),px(34.2966),py(33.4673),px(32.4844),py(33.4673))
        d:line_to(px(9.51561),py(33.4673))
        d:bezier_curve(px(7.70343),py(33.4673),px(6.23438),py(31.9982),px(6.23438),py(30.186))
        d:line_to(px(6.23438),py(13.9453))
        d:draw_stop()
        paint(d.text,"FFFFFF")
        vstroke({17.7188,28.5469,17.90081,28.61514,18.39547,28.77788,19.12572,28.97212,20.01448,29.13486,20.9847,29.2031,21.95814,29.13486,22.8545,28.97212,23.59379,28.77788,24.09602,28.61514,24.2812,28.5469},bg,1.64062)
        vstroke({15.7492,20.3455,15.7492,22.9705},bg,2.62498)
        vstroke({26.2492,20.3455,26.2492,22.9705},bg,2.62498)
        return
    end
    box(x-r,y-r,2*r,2*r,r*.52,bg)
    box(x-r+1,y-r+1,2*r-2,r*.78,r*.45,"FFFFFF",.14,1.2)
    outline(x-r,y-r,2*r,2*r,r*.52,"FFFFFF",.24,.8)

    if name == "115 网盘" then
        text(x,y,"115",r*.78,white,true,5)
    elseif name == "123 云盘" then
        text(x,y,"123",r*.76,white,true,5)
    elseif name == "UC 网盘" then
        varc(10.75,16.8,3.6,0,180,white,2.4)
        vstroke({7.15,11.6,7.15,16.8},white,2.4)
        vstroke({14.35,11.6,14.35,16.8},white,2.4)
        varc(21.2,16.05,4.15,35,325,white,2.4)
    elseif name == "夸克网盘" then
        varc(15.5,16.2,6.35,0,360,white,2.3)
        vstroke({8.2,21.2,11.2,15.6,16.8,11.8,23.8,11.2},white,1.8,.9)
        dot(px(15.5),py(16.2),2.1*s,white)
        dot(px(23.8),py(10.8),1.6*s,"DDD6FE")
    elseif name == "天翼云盘" then
        dot(px(19.6),py(13.8),5.2*s,white,.46)
        dot(px(11.1),py(18.3),3.9*s,white)
        dot(px(16.0),py(15.8),5.2*s,white)
        dot(px(21.1),py(18.4),3.7*s,white)
        box(px(10.8),py(16.9),10.5*s,5.3*s,2.1*s,white)
    elseif name == "光鸭云盘" then
        dot(px(18.2),py(11.3),3.4*s,white)
        dot(px(15.9),py(16.3),4.2*s,white)
        dot(px(19.2),py(16.1),4.0*s,white)
        dot(px(11.7),py(16.6),3.1*s,white)
        box(px(12.2),py(15.4),7.2*s,4.6*s,2.2*s,white)
        polygon(x,y,{(21.2-16)*s,(10.2-16)*s,(24.8-16)*s,(11.4-16)*s,(21.2-16)*s,(12.7-16)*s},white)
        dot(px(18.8),py(10.7),0.95*s,"B84708")
        vstroke({9.4,22.8,13.5,23.7,18.2,23.0,22.8,23.7},white,1.6,.82)
    else
        outline(x-r*.48,y-r*.34,r*.96,r*.68,r*.18,white,.9,1.2)
        dot(x,y,r*.16,white,.9)
    end
end

local function addHit(id,x,y,w,h,action,arg)
    local item = {id=id,x=x,y=y,w=w,h=h,action=action or id,arg=arg}
    hitboxes[#hitboxes+1]=item
    return item
end
local function hit(x,y)
    for i=#hitboxes,1,-1 do
        local b=hitboxes[i]
        if x>=b.x and x<=b.x+b.w and y>=b.y and y<=b.y+b.h then return b end
    end
end

local function videoSpec()
    local p = props["video-params"] or {}
    local width = p.w or 0
    local res = width>=3800 and "4K" or width>=1900 and "1080p" or width>=1280 and "720p" or nil
    local hdr = (p.gamma=="pq" or p.gamma=="hlg") and "HDR" or nil
    return res, hdr
end
local function formatRate(rate)
    if not (rate and rate>0) then return nil end
    if rate>=999500 then return fmt("%.1f MB/s",rate/1000000) end
    return fmt("%d KB/s",max(1,floor(rate/1000+.5)))
end
local function activeRateText()
    if props.pause and not props.buffering then return nil end
    return formatRate(props.rate)
end
local function rateText()
    return activeRateText() or "—"
end
local function bufferText()
    return "缓冲 " .. (props.buffer and tostring(floor(props.buffer)) .. " s" or "—")
end
local function drawShade()
    local d=props["osd-dimensions"]
    local key = fmt("%d:%d:%03d",d.w,d.h,floor(opacity*255))
    if lastShade==key then return end
    lastShade=key
    buf={}
    -- Static edge attenuation in a separate overlay: no video readback and
    -- no rebuilding the gradient on every clock tick.
    local bottom = floor(min(342*scale,d.h*.54))
    local steps = 144
    for i=0,steps-1 do
        local t=(i+.5)/steps
        local y1,y2=floor(i*bottom/steps),floor((i+1)*bottom/steps)
        box(0,d.h-bottom+y1,d.w,y2-y1,0,"010806",.96*t*t*(3-2*t))
    end
    for i=0,47 do
        local y=floor(i*scale*2)
        box(0,y,d.w,floor((i+1)*scale*2)-y,0,"020B0A",.57*(1-i/48)^2)
    end
    shade.res_x,shade.res_y,shade.data=d.w,d.h,table.concat(buf,"\n")
    shade:update()
end

-- A still is never presented as a frame at the preview timestamp. Only a
-- short episode reference goes upstream; the application owns all bitmaps.
local art, artTimer, wantedArt = nil, nil, nil
local function artwork(kind,id)
    requestNo=requestNo+1
    mp.commandv("script-message","mediary.osc.intent",utils.format_json({
        v=1,sessionId=scene.sessionId,generation=scene.generation,trackRev=scene.trackRev,
        requestId=requestNo,kind=kind,choiceId=id}))
    return requestNo
end
local function syncArt(want)
    if (not art and not want) or (art and want and art.key==want.key) then return end
    stop(artTimer)
    if art and art.request then artwork("clear",art.id) end
    art=want
    if art then
        artTimer=mp.add_timeout(art.kind=="preview" and .25 or .08,function()
            if visible and art==want then art.request=artwork(art.kind,art.id) end
        end)
    end
end
local function requestArt(kind,id,position)
    local key=table.concat({kind,id,scene.trackRev,scale,W,H,position or 0},":")
    wantedArt={kind=kind,id=id,key=key}
    return art and art.key==key and art.available
end

local function timeline(x1,x2,y,position,duration)
    local preview = (drag and drag.action=="timeline") or (not drag and hover=="timeline")
    local at=preview and clamp((props.mx-x1)/(x2-x1),0,1) or 0
    local play = (x2-x1)*clamp((drag and preview and duration*at or position)/max(1,duration),0,1)
    local height = preview and 7 or 4
    local function rail(w,fg,a) box(x1,y-height/2,w,height,height/2,fg,a) end
    rail(x2-x1,"FFFFFF",.22)
    if props.buffer and duration>0 then rail((x2-x1)*min(1,(position+props.buffer)/duration),"FFFFFF",.28) end
    if play>0 then box(x1,y-2,play,5,2,"23DB82",.25,5); rail(play,"43DC8A",1) end
    dot(x1+play,y,10.5,white,.15); dot(x1+play,y,preview and 7.6 or 6.5,white)
    text(37,y,clock(position),13.5,white,true)
    text(W-37,y,duration>0 and "-"..clock(duration-position) or "—",13.5,white,true,6)
    if duration>0 then
        addHit("timeline",x1-2,y-12,x2-x1+4,24,"timeline",{start=x1,width=x2-x1,duration=duration})
        if preview then
            local bx=clamp(x1+(x2-x1)*at,94,W-94)
            local ep=current(scene.episodes,scene.selection.episode)
            local available=ep and ep.hasStill and requestArt("preview",ep.choiceId,floor(bx))
            if available and available[ep.choiceId] then
                box(bx-85,y-147,170,130,12,"0C1F1B",.97)
                text(bx-72,y-34,clock(at*duration),14,white,true)
                text(bx+72,y-34,"本集剧照",11,muted,false,6)
            else
                box(bx-45,y-50,90,31,10,"0C1F1B",.97)
                outline(bx-45,y-50,90,31,10,"C5FCE2",.22)
                text(bx,y-34,clock(at*duration),14,white,true,5)
            end
            dot(x1+(x2-x1)*at,y,4,white,.75)
        end
    end
end
local function mainControls()
    local s = scene.selection
    local ep = current(scene.episodes,s.episode)
    local ed = current(scene.editions,s.edition)
    local top = props.fullscreen and 31.5 or 36
    local y = H-46
    local title = s.title
    if ep and not s.movie then title=title .. fmt("   ·   S%02d E%02d",ep.season,ep.episode) end
    text(37,top,title,13.5,white,true,4,W-310)
    if not menu then
        local hasRate = activeRateText() ~= nil
        local hasBuf = props.buffer and props.buffer>=0
        if hasRate or hasBuf or props.buffering then
            local x=W-259
            box(x,top-15.5,196,31,15.5,"0C1D1A",hover=="stats" and .97 or .84)
            icon("signal",x+20,top,green)
            text(x+70,top,rateText(),12,white,false,5)
            dot(x+114,top,1.4,muted)
            text(x+153,top,bufferText(),12,white,false,5)
            addHit("stats",x,top-18,196,36,"menu","stats")
        else
            local x=W-145
            box(x,top-15.5,82,31,15.5,"0C1D1A",hover=="stats" and .97 or .84)
            icon("signal",x+20,top,green)
            text(x+52,top,"信息",12,white,false,5)
            addHit("stats",x,top-18,82,36,"menu","stats")
        end
        icon("keys",W-37,top,hover=="keys" and green or white)
        addHit("keys",W-57,top-18,40,36,"menu","keys")
    end

    local info = ep and not s.movie and fmt("第 %d 季 · 第 %d 集   %s",ep.season,ep.episode,ep.title) or ""
    text(37,H-(info=="" and 144 or 165),s.title,32,white,true,4,W-443)
    text(37,H-129,info,13.5,"DBE7E3",false,4,W-443)
    if not menu then
        local right = W-40
        if #scene.editions>1 then
            stroke(right-9,H-131,{-3,-1.5,0,1.5,3,-1.5},white,1.3)
            right=right-26
        end
        local res,hdr=videoSpec()
        for _,badge in ipairs({hdr or "",res or ""}) do
            if badge~="" then
                local w=#badge>3 and 43 or 29
                right=right-w
                outline(right,H-140,w,18,4,white,.72,.9)
                text(right+w/2,H-131,badge,10.5,white,true,5)
                right=right-8
            end
        end
        if ed then
            text(right-3,H-131,ed.brand,13.5,white,true,6)
            local labelW = max(46, approxWidth(ed.brand, 13.5))
            local bx=right-3-labelW-18
            brand(bx,H-131,ed,10.5)
            if #scene.editions>1 then addHit("source",bx-16,H-150,W-bx-10,38,"menu","edition") end
        end
        local duration=props.duration or 0
        local x1,x2=duration>=3600 and 112 or 88,W-(duration>=3600 and 119 or 97)
        timeline(x1,x2,H-90,props["time-pos"] or 0,duration)
    end

    local d = props["osd-dimensions"]
    local compact = d ~= nil and d.w ~= nil and d.w <= 1040
    local function roundButton(id,name,x)
        if hover==id then dot(x,y,19,"FFFFFF",.12) end
        icon(name,x,y,white)
        addHit(id,x-21,y-22,42,44)
    end
    if hover=="play" then dot(58,y,26,green,.29,3) end
    dot(58,y,hover=="play" and 23 or 22,white)
    icon(s.finished and "replay" or props.pause and "play" or "pause",58,y,ink)
    addHit("play",34,y-24,48,48)
    local stepGap = compact and 40 or 48
    roundButton("back","back",58+stepGap+9)
    roundButton("forward","forward",58+stepGap*2+9)
    local vx=58+stepGap*2+57
    if s.next then roundButton("next","next",58+stepGap*3+9); vx=58+stepGap*3+57 end
    roundButton("mute",(props.mute or props.volume==0) and "mute" or "volume",vx)
    local volume=clamp((props.volume or 0)/100,0,1)
    local sliderW = compact and 52 or 72
    local slider=vx+22
    box(slider,y-1.5,sliderW,3,1.5,white,.35)
    box(slider,y-1.5,volume*sliderW,3,1.5,props.mute and muted or "ACECC9")
    dot(slider+volume*sliderW,y,hover=="volume" and 8 or 7,props.mute and muted or "35D57F")
    addHit("volume",slider-4,y-14,sliderW+8,28,"volume",{start=slider,width=sliderW})
    if hover=="volume" or drag and drag.action=="volume" then text(slider+sliderW/2,y-24,fmt("%d%%",floor(volume*100+.5)),12,white,true,5) end

    roundButton("full","full",W-(compact and 44 or 55))
    local edge=W-(compact and 72 or 88)
    for _,name in ipairs({"speed","audio","sub","edition","episode"}) do
        if (name~="episode" or #scene.episodes>1) and (name~="edition" or #scene.editions>1) then
            local label=name=="speed" and speedLabel(props.speed) or labels[name]
            local w=name=="speed" and (#label>4 and (compact and 74 or 84) or (compact and 58 or 65)) or (compact and 66 or 77)
            local left=edge-w
            local on=menu and (menu.name==name or menu.name=="confirm" and name=="edition")
            local fg=on and green or white
            box(left,y-18.5,w,37,18.5,"F2FFF9",on and .16 or hover==name and .14 or .088)
            icon(name,left+(compact and 17 or 21),y,fg)
            text(left+(compact and 29 or 34),y,label,compact and 12 or 13,fg,true)
            addHit(name,left,y-20,w,40,"menu",name)
            edge=left-(compact and 4 or 5)
        end
    end
end

local langs={zh="中文",chi="中文",zho="中文",["zh-hans"]="简体中文",chs="简体中文",cht="繁體中文",
    ["zh-hant"]="繁體中文",cmn="普通话",yue="粤语",en="English",eng="English",ja="日本語",jpn="日本語",
    kor="한국어",ko="한국어",fra="Français",deu="Deutsch",spa="Español"}
local function trackName(t)
    local id=t.choiceId:sub(2)
    local lang=langs[t.lang:lower()]
    if t.title~="" then return t.title end
    if lang then return lang end
    if t.lang~="" and t.lang~="und" then return t.lang end
    return t.choiceId:sub(1,1)=="s" and (t.external and "外挂字幕" or "内嵌字幕") or "音轨 "..id
end
local function indexEpisodes()
    seasonList, episodesBySeason, episodeIndexBySeason = {}, {}, {}
    if not scene or type(scene.episodes)~="table" then return end
    local seen={}
    for _,ep in ipairs(scene.episodes) do
        local season=ep.season
        if not seen[season] then
            seen[season]=true
            seasonList[#seasonList+1]=season
            episodesBySeason[season]={}
            episodeIndexBySeason[season]={}
        end
        local list=episodesBySeason[season]
        local idx=#list+1
        ep._label=fmt("%02d    %s",ep.episode,ep.title~="" and ep.title or "第 "..ep.episode.." 集")
        ep._detail=ep.watched and "已看完" or ep.at>0 and "看到 "..clock(ep.at) or ep.minutes and ep.minutes.." 分钟" or ""
        list[idx]=ep
        episodeIndexBySeason[season][ep.choiceId]=idx
    end
end
local function episodeRow(ep,s)
    local on=ep.choiceId==s.episode
    local detail=on and not s.finished and "正在看 · "..clock(props["time-pos"]) or ep._detail
    return {label=ep._label,detail=detail,selected=on,id=ep.choiceId,ep=ep}
end
local function rowsFor(name)
    local rows={}
    local s=scene.selection
    if name=="episode" then
        for _,ep in ipairs(episodesBySeason[menu.season] or {}) do
            rows[#rows+1]=episodeRow(ep,s)
        end
    elseif name=="edition" then
        for _,ed in ipairs(scene.editions) do
            local head = {}
            if ed.quality and ed.quality~="" then head[#head+1]=ed.quality end
            if ed.codec and ed.codec~="" then head[#head+1]=ed.codec end
            if ed.hdr and ed.hdr~="" then head[#head+1]=ed.hdr end
            local meta = {}
            if ed.cutEvidence and ed.cutEvidence~="" then meta[#meta+1]=ed.cutEvidence
            elseif ed.durationDiffSeconds and ed.durationDiffSeconds~=0 then
                local m = max(1, floor(math.abs(ed.durationDiffSeconds)/60+.5))
                meta[#meta+1]="与当前版本相差 "..m.." 分钟"
            end
            if ed.audioSummary and ed.audioSummary~="" then meta[#meta+1]=ed.audioSummary end
            if ed.size and ed.size~="" then meta[#meta+1]=ed.size end
            local label = ed.label..(#head>0 and ("   "..table.concat(head," · ")) or "")
            rows[#rows+1]={label=label,detail=table.concat(meta," · "),selected=ed.choiceId==s.edition,id=ed.choiceId,ed=ed}
        end
    elseif name=="sub" or name=="audio" then
        local sub=name=="sub"
        local selected=props[sub and "sid" or "aid"]
        local subSourceLabels={embedded="内嵌",sidecar="随片",shared="影院共享",["local"]="本地字幕",temp="本机临时"}
        for _,t in ipairs(scene.tracks) do
            if t.choiceId:sub(1,1)==(sub and "s" or "a") then
                local id=tonumber(t.choiceId:sub(2))
                local codec=t.codec:upper()
                local detail=sub and (subSourceLabels[t.source] or (t.external and "随片" or "内嵌")) or codec
                local more=sub and codec or t.channels
                if more~="" then detail=detail..(detail=="" and "" or " · ")..more end
                if sub and t.versionLabel and t.versionLabel~="" then detail=detail.." · "..t.versionLabel end
                rows[#rows+1]={label=trackName(t),detail=detail,selected=id==selected,id=id}
            end
        end
        if sub then rows[#rows+1]={label="关闭字幕",selected=not tonumber(selected),id="no"} end
    elseif name=="speed" then
        for _,v in ipairs(speeds) do
            rows[#rows+1]={label=speedLabel(v)..(v==1 and "    标准" or ""),id=v,selected=props.speed==v}
        end
    elseif name=="recovery" and scene.recovery then
        if scene.recovery.kind=="promo" then
            if #scene.editions>1 then rows[#rows+1]={label="切换其他版本",id="switch"} end
            rows[#rows+1]={label="重试",id="retry"}
        else
            if scene.recovery.position>0 then rows[#rows+1]={label="按比例继续",id="current"} end
            rows[#rows+1]={label="从头播放",id="restart"}
        end
    elseif name=="confirm" and confirmation then
        rows={{label="保留原版",id="cancel"}, {label="从当前时间切换   "..clock(confirmation.position),id="current"},
            {label="从头切换",id="restart"}}
        if confirmation.duration and confirmation.position>=confirmation.duration then table.remove(rows,2) end
    end
    return rows
end
local function seasons()
    return seasonList
end
local function panel(x,y,w,h,title)
    box(x,y+7,w,h,20,"010504",.48,11)
    box(x,y,w,h,20,"12201C",.974)
    outline(x,y,w,h,20,"CEEBDE",.16)
    text(x+20,y+26,title,16.5,white,true)
    icon("close",x+w-29,y+26,hover=="close" and green or white)
    addHit("panel",x,y,w,h,"none")
    addHit("close",x+w-49,y+6,40,40)
end
local function infoPanel(name)
    local rows
    if name=="keys" then
        rows={{"播放 / 暂停","Space"},{"快退 / 快进 10 秒","←   →"},{"静音 / 全屏","M    F"},{"选集 / 版本","E    V"},
            {"字幕 / 音轨","J    A"},{"字幕提前 / 延后","Z    X"},{"减速 / 加速","[    ]"},{"移动焦点","↑   ↓"},{"选择 / 返回","Enter    Esc"}}
    else
        local ed=current(scene.editions,scene.selection.edition)
        local track=current(scene.tracks,"a"..tostring(props.aid))
        local res,hdr=videoSpec()
        local p=props["video-params"] or {}
        rows={{"片源",ed and ed.brand or "—"},{"画面",(res or (p.w and p.h and p.w.." × "..p.h) or "—")..(hdr and " · HDR" or "")},
            {"当前音轨",track and trackName(track) or "—"},{"缓冲",props.buffer and floor(props.buffer).." 秒" or "—"},
            {"读取速度",rateText()},{"片长",props.duration and clock(props.duration) or "—"}}
    end
    local w,x,y=282,W-310,61
    panel(x,y,w,62+32*#rows,labels[name])
    for i,r in ipairs(rows) do
        text(x+21,y+31+32*i,r[1],12.5,muted)
        text(x+w-21,y+31+32*i,r[2],13,white,true,6,151)
    end
end
local function menuPanel()
    local name=menu.name
    if name=="stats" or name=="keys" then infoPanel(name); return end
    if name=="confirm" and not confirmation then menu=nil; return end
    local isEpisode=name=="episode"
    local seasonEps=isEpisode and (episodesBySeason[menu.season] or {}) or nil
    local rows=isEpisode and nil or rowsFor(name)
    local rowCount=isEpisode and #seasonEps or #rows
    local w=({speed=190,audio=270,episode=320,edition=333,confirm=333,recovery=424})[name] or 320
    local x=W-w-25
    local rowH=(name=="speed" or name=="confirm" or name=="recovery") and 41 or 58
    local header=isEpisode and 88 or (name=="confirm" or name=="recovery") and 105 or 50
    local footer=name=="sub" and 96 or 14
    local visibleRows=max(1,min(7,rowCount,floor((H-126-header-footer)/rowH)))
    local h=header+footer+visibleRows*rowH
    local y=H-83-h
    panel(x,y,w,h,labels[name])
    if isEpisode then
        local list=seasons()
        local selected=1
        for i,n in ipairs(list) do if n==menu.season then selected=i end end
        local first=clamp(selected-1,1,max(1,#list-2))
        local tx=x+17
        for i=first,min(first+2,#list) do
            local n=list[i]
            local chosen=n==menu.season
            local id="season"..n
            box(tx,y+48,75,32,10,white,chosen and .12 or hover==id and .08 or .035)
            text(tx+37.5,y+64,n==0 and "特别篇" or "第 "..n.." 季",12,chosen and white or muted,true,5)
            addHit(id,tx,y+47,75,34,"season",n)
            tx=tx+79
        end
    elseif name=="recovery" and scene.recovery then
        local promo=scene.recovery.kind=="promo"
        text(x+21,y+61,promo and "网盘仅返回了试看短片" or "这个版本的片长不同",14.5,white,true)
        local hint=scene.recovery.minute and "请检查网盘会员状态，或切换其他版本" or "请重试或切换其他版本"
        text(x+21,y+84,promo and hint or "原进度可能对应不同画面",12.5,muted)
    elseif name=="confirm" then
        local label="还不能确认两个版本的片长"
        if confirmation.duration and props.duration then
            local delta=confirmation.duration-props.duration
            label="这个版本"..(delta>=0 and "长 " or "短 ")..clock(math.abs(delta))
        end
        text(x+21,y+62,label,14.5,white,true)
        text(x+21,y+84,"不同剪辑的同一时间可能对应不同画面",12.5,muted)
    end
    if rowCount==0 then text(x+w/2,y+header+26,"暂无可选音轨",13,muted,false,5) end
    local count=rowCount+(name=="sub" and 3 or 0)
    menu.focus=clamp(menu.focus,1,max(1,count))
    local first=clamp(menu.first,1,max(1,rowCount-visibleRows+1))
    if menu.keyMode and menu.focus<=rowCount then
        if menu.focus<first then first=menu.focus end
        if menu.focus>=first+visibleRows then first=menu.focus-visibleRows+1 end
    end
    menu.first, menu.visible, menu.rowCount = first, visibleRows, rowCount
    menu.maxFirst=max(1,rowCount-visibleRows+1)
    local last=min(first+visibleRows-1,rowCount)
    local thumbs
    if isEpisode and not pending then
        for i=first,last do
            if seasonEps[i].hasStill then thumbs=requestArt("stills",seasonEps[first].choiceId,H); break end
        end
    end
    for i=first,last do
        local row=isEpisode and episodeRow(seasonEps[i],scene.selection) or rows[i]
        local ry=y+header+(i-first)*rowH
        local cy=ry+rowH/2
        local id="row"..i
        local on=row.selected
        local fg=on and green or white
        if on then box(x+14,ry,w-28,rowH,12,"37E386",.126)
        elseif hover==id then box(x+14,ry,w-28,rowH,12,white,.073) end
        if menu.keyMode and menu.focus==i then outline(x+14,ry,w-28,rowH,12,"C9F4E0",.9,1.45) end
        local tx=x+26
        if row.ed then
            brand(tx+12,cy,row.ed,13)
            tx=tx+38
        elseif row.ep and row.ep.hasStill and wantedArt and (not thumbs or thumbs[row.id]) then
            tx=tx+84
        end
        local detail=row.detail and row.detail~=""
        text(tx,cy-(detail and 10 or 0),row.label,13.5,fg,name~="speed" or on,4,x+w-tx-53)
        if detail then text(tx,cy+11,row.detail,11.7,muted,false,4,x+w-tx-50) end
        if row.ep then icon(on and "audio" or "smallplay",x+w-33,cy,fg)
        elseif on then icon("check",x+w-33,cy,green) end
        addHit(id,x+14,ry,w-28,rowH,"row",i)
    end
    if rowCount>visibleRows then
        local rail=visibleRows*rowH
        local hot=hover=="scroll" or drag and drag.action=="scroll"
        local width=hot and 6 or 4
        local thumb=min(rail,max(28/min(scale,1),rail*visibleRows/rowCount))
        local travel=rail-thumb
        local top=y+header+travel*(first-1)/(menu.maxFirst-1)
        box(x+w-8-width/2,top,width,thumb,width/2,hot and green or muted,hot and .94 or .72)
        -- Hit test after the rows. Keep at least 16 physical pixels even at
        -- minimum window size. The visual thumb never covers the checkmark.
        local zone=max(18,16/scale)
        addHit("scroll",x+w-zone,y+header,zone,rail,"scroll",
            {owner=menu,top=top,thumb=thumb,travel=travel,start=y+header})
    end
    if name=="sub" then
        local fy=y+h-footer
        box(x+14,fy,w-28,1,0,white,.12)
        text(x+25,fy+24,"字幕时间",12.5,muted)
        text(x+w/2,fy+63,delayLabel(props["sub-delay"] or 0),13.5,white,true,5)
        local buttons={{20,63,88,"− 0.5 s   Z",-0.5},{w-108,63,88,"+ 0.5 s   X",0.5},{w-67,24,48,"复原",0}}
        for i,b in ipairs(buttons) do
            local id="delay"..i
            local bx,by=x+b[1],fy+b[2]
            box(bx,by-15,b[3],30,9,white,hover==id and .14 or i==3 and 0 or .064)
            if menu.keyMode and menu.focus==rowCount+i then outline(bx,by-15,b[3],30,9,white,.84,1.3) end
            text(bx+b[3]/2,by,b[4],12,i==3 and green or white,false,5)
            addHit(id,bx,by-16,b[3],32,"delay",b[5])
        end
    end
end

local baseSubMarginR = nil
local function subtitles(up, avoidRight)
    if not up then
        if baseSub then mp.set_property_number("sub-pos",baseSub); baseSub=nil end
        if baseSubMarginR then mp.set_property_number("sub-margin-x",baseSubMarginR); baseSubMarginR=nil end
        return
    end
    if not baseSub then baseSub=mp.get_property_number("sub-pos",100) end
    -- Keep dialogue just above the title. mpv still owns subtitle styling.
    local target=min(baseSub,clamp(100-18800/H,63,87))
    if math.abs(mp.get_property_number("sub-pos",100)-target)>.1 then mp.set_property_number("sub-pos",target) end
    if avoidRight then
        if not baseSubMarginR then baseSubMarginR=mp.get_property_number("sub-margin-x",22) end
        local margin=max(baseSubMarginR,floor(min(220,W*.18)))
        if math.abs(mp.get_property_number("sub-margin-x",22)-margin)>.5 then mp.set_property_number("sub-margin-x",margin) end
    elseif baseSubMarginR then
        mp.set_property_number("sub-margin-x",baseSubMarginR)
        baseSubMarginR=nil
    end
end
local function release()
    visible=false
    syncArt(nil)
    stop(tick); tick=nil
    stop(telemetryTimer); telemetryTimer=nil
    stop(hideTimer); hideTimer=nil
    stop(noticeTimer); noticeTimer=nil
    fadeStart,lastShade,hover,drag,press=nil,nil,nil,nil,nil
    hitboxes={}
    hud:remove(); shade:remove()
    subtitles(false)
    bindMouse(false)
end
local function fallback()
    if stopped then return end
    stopped=true
    release()
    mp.set_property_bool("osc",true)
    if _G.exit then _G.exit() else mp.keep_running=false end
end
local function guarded(fn)
    return function(...)
        if stopped then return end
        local ok,err=pcall(fn,...)
        if not ok then
            -- A broken HUD must leave the player controllable. No metadata in logs.
            mp.msg.warn("Cinema controls unavailable at line "..(tostring(err):match(":(%d+):") or "?"))
            fallback()
        end
    end
end
local function pinned()
    return props.pause or props.buffering or menu or drag or pending or notice or scene and scene.selection.finished
end
local function observeClock(name,value)
    props[name]=value
    invalidate()
end
render=function()
    tick=nil
    if not visible or not scene then return end
    lastFrame=mp.get_time()
    if fadeStart and not pinned() then
        opacity=1-min(1,(lastFrame-fadeStart)/.20)
        if opacity<=0 then
            mp.unobserve_property(observeClock)
            release()
            return
        end
        invalidate()
    end
    local d=props["osd-dimensions"]
    if not d or not d.w or not d.h or d.w<=0 or d.h<=0 then return end
    scale=min(d.w/1188,d.h/622)
    W,H=floor(d.w/scale+.5),floor(d.h/scale+.5)
    subtitles(true, menu ~= nil and menu.name ~= "stats" and menu.name ~= "keys")
    drawShade()
    buf,hitboxes,wantedArt={},{},nil
    mainControls()
    if menu then menuPanel() end
    syncArt(wantedArt)
    local msg=notice or pending and not confirmation and "正在打开…"
    if not msg and props.buffering then
        local parts={"缓冲中"}
        local r=activeRateText()
        if r then parts[#parts+1]=r end
        if props.buffer and props.buffer>=0 then parts[#parts+1]=floor(props.buffer).." s" end
        msg=table.concat(parts," · ")
    end
    if msg then
        local x=(W-(menu and 300 or 0))/2
        local w=min(450,max(160,approxWidth(msg,13.5)+44))
        local cy=floor(H*.16)
        box(x-w/2,cy-18.5,w,37,18.5,"0C201A",.96)
        text(x,cy,msg,13.5,white,true,5,w-20)
    end
    hud.res_x,hud.res_y,hud.data=W,H,table.concat(buf,"\n")
    hud:update()
    bindMouse(drag or press or menu or hit(props.mx or -1,props.my or -1))
end
invalidate=function()
    if not visible or tick or stopped then return end
    tick=mp.add_timeout(max(0,1/(menu and 60 or 30)-(mp.get_time()-lastFrame)),guarded(render))
end
local function readCacheRate()
    local rate=mp.get_property_number("cache-speed")
    if not (rate and rate>0) then
        local dcs=mp.get_property_native and mp.get_property_native("demuxer-cache-state")
        if type(dcs)=="table" and type(dcs["raw-input-rate"])=="number" and dcs["raw-input-rate"]>0 then
            rate=dcs["raw-input-rate"]
        end
    end
    if not (rate and rate>0) then
        local sub=mp.get_property_number("demuxer-cache-state/raw-input-rate")
        if sub and sub>0 then rate=sub end
    end
    return (rate and rate>0) and rate or nil
end
local function telemetry()
    local buffering=mp.get_property_bool("paused-for-cache",false)
    local idle=mp.get_property_bool("demuxer-cache-idle",false)
    local rate=(buffering or not idle) and readCacheRate() or nil
    local buffer=mp.get_property_number("demuxer-cache-duration")
    local changed=rate~=props.rate or buffer~=props.buffer
    props.rate=rate
    props.buffer=buffer
    local bufChanged=applyBuffering(buffering,false)
    if changed and not bufChanged then invalidate() end
end
local function scheduleHide()
    stop(hideTimer)
    if not pinned() then
        hideTimer=mp.add_timeout(3.2,guarded(function()
            if not pinned() then fadeStart=mp.get_time(); invalidate() end
        end))
    end
end
applyBuffering=function(value,refresh)
    local was=props.buffering==true
    local now=value==true
    if was==now then return false end
    props.buffering=now
    if refresh then telemetry() end
    if now then
        wake()
    else
        scheduleHide()
        invalidate()
    end
    return true
end
wake=function()
    if not active or stopped then return end
    if not visible then
        visible=true
        mp.observe_property("time-pos","number",observeClock)
        telemetry()
        telemetryTimer=mp.add_periodic_timer(1,guarded(telemetry))
    end
    opacity,fadeStart=1,nil
    scheduleHide()
    invalidate()
end
setNotice=function(s)
    stop(noticeTimer)
    notice=s
    noticeTimer=mp.add_timeout(2.4,guarded(function() notice=nil; scheduleHide(); invalidate() end))
    wake()
end

local function latestPending()
    local best
    for _,req in pairs(pendingById) do
        if not best or req.requestId>best.requestId then best=req end
    end
    return best
end
local function sendIntent(kind,id)
    if not scene or not id then return end
    if kind=="edition" or kind=="current" or kind=="restart" then
        if not pending then
            switchSubDelay=roundDelay(props["sub-delay"] or 0)
        end
    elseif kind=="episode" or kind=="replay" then
        if not pending then switchSubDelay=nil end
    elseif kind=="cancel" then
        switchSubDelay,rollbackSubDelay=nil,nil
    end
    requestNo=requestNo+1
    local req={requestId=requestNo,id=id}
    pendingById[requestNo]=req
    pending=req
    if menu and menu.name=="confirm" then menu=nil end
    confirmation,notice=nil,nil
    local json=utils.format_json({v=1,sessionId=scene.sessionId,generation=scene.generation,
        trackRev=scene.trackRev,requestId=requestNo,kind=kind,choiceId=id})
    mp.commandv("script-message","mediary.osc.intent",json)
    wake()
end
local function closeMenu()
    if confirmation then sendIntent("cancel",confirmation.id) end
    menu,hover,drag,press=nil,nil,nil,nil
    wake()
end
setMenu=function(name,keyboard)
    if name=="episode" and #scene.episodes<2 or name=="edition" and #scene.editions<2 then return end
    if menu and (menu.name==name or menu.name=="confirm") then closeMenu(); return end
    local ep=current(scene.episodes,scene.selection.episode)
    local season=ep and ep.season or 1
    drag,press=nil,nil
    menu={name=name,focus=1,keyMode=keyboard==true,first=1,season=season,delta=0}
    if name=="episode" then
        local map=episodeIndexBySeason[season]
        menu.focus=(map and map[scene.selection.episode]) or 1
    else
        for i,row in ipairs(rowsFor(name)) do if row.selected then menu.focus=i end end
    end
    menu.first=max(1,menu.focus-1)
    hover=nil
    wake()
end
local function changeDelay(step)
    local sid=tonumber(props.sid)
    if not sid then setNotice("请先选择字幕"); return end
    local n=step==0 and 0 or roundDelay((props["sub-delay"] or 0)+step)
    if awaitingSubCommit then
        pendingSubDelay=n
    else
        pendingSubDelay=nil
        offsets[sid]=n
    end
    if switchSubDelay~=nil then switchSubDelay=n end
    props["sub-delay"]=n
    mp.set_property_number("sub-delay",n)
    if not menu or menu.name~="sub" then setNotice("字幕时间   "..delayLabel(n)) end
end
local function applyRow(i)
    if not menu then return end
    local name=menu.name
    if name=="episode" then
        local ep=(episodesBySeason[menu.season] or {})[i]
        if not ep then return end
        if ep.choiceId==scene.selection.episode and not scene.selection.finished then closeMenu()
        else sendIntent("episode",ep.choiceId) end
        return
    end
    local rows=rowsFor(name)
    local row=rows[i]
    if not row then
        if name=="sub" and i<=#rows+3 then changeDelay(({-0.5,0.5,0})[i-#rows]) end
        return
    end
    if name=="recovery" and scene.recovery then
        if row.id=="switch" then setMenu("edition",true)
        else sendIntent(row.id=="retry" and "edition" or row.id,scene.selection.edition) end
    elseif name=="edition" then
        if row.selected and not scene.selection.finished then closeMenu()
        else sendIntent(name,row.id) end
    elseif name=="confirm" and confirmation then
        local id=confirmation.id
        menu=nil
        sendIntent(row.id,id)
    elseif name=="speed" then
        mp.set_property_number("speed",row.id)
        closeMenu()
    else
        if name=="sub" then
            commitPendingSubDelay()
            mp.set_property("sid",tostring(row.id))
            if row.id~="no" then mp.set_property_bool("sub-visibility",true) end
        else
            mp.set_property_number("aid",row.id)
            closeMenu()
        end
    end
end
local function adjustSpeed(step)
    local n=props.speed or 1
    local target=step>0 and speeds[#speeds] or speeds[1]
    for i=1,#speeds do
        local v=speeds[step>0 and i or (#speeds-i+1)]
        if step*(v-n)>.01 then target=v; break end
    end
    mp.set_property_number("speed",target)
end
local function move(step)
    if not menu then mp.commandv("add","volume",step*-3); return end
    local count
    if menu.name=="episode" then count=#(episodesBySeason[menu.season] or {})
    else count=#rowsFor(menu.name)+(menu.name=="sub" and 3 or 0) end
    if count==0 then return end
    if not menu.keyMode and menu.visible then
        -- Enter keyboard mode from the visible page, never jump to a
        -- previously focused off-screen row or a delay control.
        local last=menu.first+menu.visible-1
        if menu.focus<menu.first or menu.focus>last then
            menu.focus=step>0 and menu.first-1 or last+1
        end
    end
    -- Keep the existing keyboard cycle for version and action pickers.
    -- A scroll event never calls this function.
    if menu.name=="episode" or menu.name=="sub" then menu.focus=clamp(menu.focus+step,1,count)
    else menu.focus=((menu.focus+step-1)%count)+1 end
    menu.keyMode,menu.delta=true,0
    hover=nil
end
local function changeSeason(n)
    menu.season,menu.delta=n,0
    local map=episodeIndexBySeason[n]
    menu.focus=(map and map[scene.selection.episode]) or 1
    menu.first=max(1,menu.focus-1)
end
local function cycleSub()
    local list={}
    for _,t in ipairs(scene.tracks or {}) do
        if t.choiceId:sub(1,1)=="s" then
            list[#list+1]={id=tonumber(t.choiceId:sub(2)),label=trackName(t)}
        end
    end
    list[#list+1]={id="no",label="关闭字幕"}
    local currentId=tonumber(props.sid) or "no"
    local idx=1
    for i,item in ipairs(list) do if item.id==currentId then idx=i; break end end
    local nextItem=list[(idx % #list)+1]
    commitPendingSubDelay()
    mp.set_property("sid",tostring(nextItem.id))
    if nextItem.id~="no" then mp.set_property_bool("sub-visibility",true) end
    setNotice(nextItem.label)
end
local function cycleAudio()
    local list={}
    for _,t in ipairs(scene.tracks or {}) do
        if t.choiceId:sub(1,1)=="a" then
            list[#list+1]={id=tonumber(t.choiceId:sub(2)),label=trackName(t)}
        end
    end
    if #list==0 then setNotice("暂无可选音轨"); return end
    local currentId=tonumber(props.aid)
    local idx=0
    for i,item in ipairs(list) do if item.id==currentId then idx=i; break end end
    local nextItem=list[(idx % #list)+1]
    mp.set_property_number("aid",nextItem.id)
    setNotice(nextItem.label)
end
act=function(action,arg,keyboard)
    if not active or stopped then return end
    if action=="menu" then setMenu(arg,keyboard)
    elseif action=="cycle-sub" then cycleSub()
    elseif action=="cycle-audio" then cycleAudio()
    elseif action=="close" then
        if menu then closeMenu() elseif props.fullscreen then mp.set_property_bool("fullscreen",false) end
    elseif action=="row" then applyRow(arg)
    elseif action=="season" and menu then changeSeason(arg)
    elseif action=="delay" then changeDelay(arg)
    elseif action=="move" then move(arg)
    elseif action=="enter" and menu then
        if not menu.keyMode then
            local rows=rowsFor(menu.name)
            menu.focus=clamp(menu.first or 1,1,max(1,#rows))
            menu.keyMode=true
        else
            applyRow(menu.focus)
        end
    elseif action=="play" then
        if scene.recovery then menu=nil; setMenu("recovery",true)
        elseif scene.selection.finished then sendIntent("replay",scene.selection.episode)
        else mp.commandv("cycle","pause") end
    elseif action=="back" or action=="forward" then
        local step=action=="back" and -1 or 1
        if menu and menu.name=="episode" and keyboard then
            local list=seasons()
            for i,n in ipairs(list) do
                if n==menu.season then changeSeason(list[clamp(i+step,1,#list)]); break end
            end
        elseif not scene.selection.finished then mp.commandv("seek",step*10,"relative+exact") end
    elseif action=="next" then sendIntent("episode",scene.selection.next)
    elseif action=="speed" then adjustSpeed(arg)
    elseif action=="mute" then mp.commandv("cycle","mute")
    elseif action=="full" then mp.commandv("cycle","fullscreen") end
    wake()
end

local function setPoint()
    local x,y=mp.get_mouse_pos()
    props.mx,props.my=x/scale,y/scale
    return hit(props.mx,props.my)
end
local function percent(d) return clamp((props.mx-d.arg.start)/d.arg.width,0,1) end
local function volumeAt(d)
    mp.set_property_number("volume",floor(percent(d)*100+.5))
    if props.mute then mp.set_property_bool("mute",false) end
end
local function dragScroll(d)
    local rail=d.arg
    if menu~=rail.owner or rail.travel<=0 then return end
    local fraction=clamp((props.my-rail.start-d.grab)/rail.travel,0,1)
    menu.first=1+floor(fraction*(menu.maxFirst-1)+.5)
    menu.keyMode=false
end
mouse=function(event)
    local b=setPoint()
    if event.event=="down" or event.event=="press" then
        press=b or {id="outside",action="close"}
        if menu then menu.keyMode=false end
        if b and b.action=="scroll" and b.arg.owner==menu then
            local offset=props.my-b.arg.top
            menu.delta=0
            if offset>=0 and offset<=b.arg.thumb then
                drag=b
                drag.grab=offset
            else
                menu.first=clamp(menu.first+(offset<0 and -1 or 1)*menu.visible,1,menu.maxFirst)
                press=nil
            end
        elseif b and (b.action=="timeline" or b.action=="volume") then
            drag=b
            if b.action=="volume" then volumeAt(b) end
        end
    end
    if event.event=="up" or event.event=="press" then
        local d,p=drag,press
        drag,press=nil,nil
        if p and not event.canceled then
            if d and d.action=="timeline" then
                mp.commandv("seek",percent(d)*d.arg.duration,"absolute+exact")
            elseif d and d.action=="scroll" then dragScroll(d)
            elseif d then volumeAt(d)
            elseif (b and p.id==b.id) or (not b and p.id=="outside") then act(p.action,p.arg,false) end
        end
    end
    wake()
end
local mouseBound=false
bindMouse=function(enabled)
    if enabled and not mouseBound then
        mouseBound=true
        -- Otherwise mpv starts dragging the native window at the first
        -- motion and sends a canceled button-up to a captured slider.
        mp.set_property_bool("window-dragging",false)
        mp.add_forced_key_binding("MBTN_LEFT","cinema-click",guarded(mouse),{complex=true})
    elseif not enabled and mouseBound then
        mouseBound=false
        mp.remove_key_binding("cinema-click")
        mp.set_property_bool("window-dragging",true)
    end
end
local function pointer()
    local b=setPoint()
    hover=b and b.id
    if drag and drag.action=="volume" then volumeAt(drag) end
    if drag and drag.action=="scroll" then dragScroll(drag) end
    if menu then menu.keyMode=false end
    bindMouse(menu or b or press or drag)
    wake()
end
local function wheel(dir,event)
    if event and (event.canceled or event.event=="up") then return end
    local amount=math.abs(event and tonumber(event.scale) or 1)
    if menu and menu.name~="keys" and menu.name~="stats" then
        if drag then return end
        menu.keyMode=false
        if menu.delta*dir<0 then menu.delta=0 end
        menu.delta=menu.delta+amount*dir
        local steps=floor(math.abs(menu.delta)+.000001)
        if steps>0 then
            menu.first=clamp(menu.first+dir*steps,1,menu.maxFirst or 1)
            menu.delta=menu.delta-dir*steps
            hover=nil
        end
    else mp.commandv("add","volume",-dir*3*amount) end
    wake()
end
local function bind()
    local map={
        {"SPACE","play"},{"LEFT","back"},{"RIGHT","forward"},{"m","mute"},{"f","full"},
        {"e","menu","episode"},{"v","menu","edition"},{"j","cycle-sub"},{"a","cycle-audio"},
        {"z","delay",-.5},{"x","delay",.5},{"[","speed",-1},{"]","speed",1},
        {"UP","move",-1},{"DOWN","move",1},{"ENTER","enter"},{"KP_ENTER","enter"},{"ESC","close"},
        {"?","menu","keys"},
    }
    for i,b in ipairs(map) do
        local action,arg=b[2],b[3]
        local handle=guarded(function() act(action,arg,true) end)
        local opts={repeatable=action=="move" or action=="back" or action=="forward"}
        mp.add_forced_key_binding(b[1],"cinema-key-"..i,handle,opts)
        if b[1]:match("^%l$") then mp.add_forced_key_binding(b[1]:upper(),"cinema-shift-"..i,handle,opts) end
    end
    mp.add_forced_key_binding("MOUSE_MOVE","cinema-move",guarded(pointer))
    mp.add_forced_key_binding("MOUSE_LEAVE","cinema-leave",guarded(function()
        hover=nil
        if not drag then props.mx,props.my=-1,-1; bindMouse(false) end
        invalidate()
    end))
    local wheelFlags={complex=true,scalable=true}
    mp.add_forced_key_binding("WHEEL_UP","cinema-up",guarded(function(e) wheel(-1,e) end),wheelFlags)
    mp.add_forced_key_binding("WHEEL_DOWN","cinema-down",guarded(function(e) wheel(1,e) end),wheelFlags)
end
local function activate()
    active=true
    bind()
    for _,name in ipairs({"osd-dimensions","video-params","duration","speed","volume","mute","fullscreen",
                           "seeking","pause","sid","aid","sub-delay","focused","osc"}) do
        mp.observe_property(name,"native",guarded(function(key,value)
            local previous=props[key]
            props[key]=value
            if key=="focused" and value==false then drag,press,hover=nil,nil,nil; scheduleHide() end
            if key=="osc" and value then fallback(); return end
            if key=="sid" and previous~=value then
                syncSid(value)
            elseif key=="sub-delay" and type(value)=="number" then
                local rounded=roundDelay(value)
                local id=tonumber(props.sid)
                if pendingSubDelay~=nil or awaitingSubCommit then
                    -- Suppress transient 0 resets only during file replacement (before file-loaded);
                    -- honor explicit 0 resets made after file-loaded while downloads are still pending.
                    if rounded~=0 or fileLoadedSeen then pendingSubDelay=rounded end
                elseif id then
                    offsets[id]=rounded
                end
            end
            if key=="pause" or key=="fullscreen" or (key=="seeking" and value) then wake() else invalidate() end
        end))
    end
    mp.observe_property("paused-for-cache","bool",guarded(function(_,value)
        applyBuffering(value,true)
    end))
    mp.register_event("start-file",guarded(function()
        local preserve=switchSubDelay
        offsets,drag,press,hover={},nil,nil,nil
        awaitingSubCommit=true
        fileLoadedSeen=false
        props.rate,props.buffer=nil,nil
        props.buffering=mp.get_property_bool("paused-for-cache",false)
        if preserve~=nil then
            startResetDone=false
            pendingSubDelay=preserve
            props["sub-delay"]=preserve
            mp.set_property_number("sub-delay",preserve)
        else
            startResetDone=true
            pendingSubDelay=nil
            props["sub-delay"]=0
            mp.set_property_number("sub-delay",0)
        end
    end))
    mp.register_event("file-loaded",guarded(function()
        local sid=mp.get_property_native and mp.get_property_native("sid")
        if sid==nil then sid=props.sid end
        local id=tonumber(sid)
        if id and pendingSubDelay~=nil then
            props.sid=id
            props["sub-delay"]=pendingSubDelay
            mp.set_property_number("sub-delay",pendingSubDelay)
        end
        fileLoadedSeen=true
        wake()
    end))
end
-- Choose tracks before the initial demuxer seek. A later aid change makes
-- mpv issue a second, earlier seek and throw away the first video packets.
local initial, pendingLoad = true, nil
local function resumeLoad(aid, sid)
    if not pendingLoad then return end
    local hook = pendingLoad
    pendingLoad = nil
    if aid and aid:match("^%d+$") then mp.set_property("file-local-options/aid",aid) end
    if sid and sid:match("^%d+$") then mp.set_property("file-local-options/sid",sid) end
    hook:cont()
end
mp.register_script_message("mediary.preselected",resumeLoad)
mp.add_hook("on_preloaded",50,function(hook)
    if not initial then return end
    initial = false
    if not active then return end
    hook:defer()
    pendingLoad = hook
    mp.add_timeout(0.5,resumeLoad)
    mp.commandv("script-message","mediary.osc.preload")
end)

local function ready()
    mp.commandv("script-message","mediary.osc.ready",utils.format_json({
        v=1,script=script,capabilities={"ass-events","input","switch"}}))
end
local function stamp(value)
    return type(value)=="table" and value.v==1 and type(value.sessionId)=="string" and
        type(value.generation)=="number" and type(value.trackRev)=="number" and
        (not scene or value.sessionId==scene.sessionId and value.generation==scene.generation and value.trackRev>=scene.trackRev)
end
mp.register_script_message("mediary.hello",ready)
mp.register_script_message("mediary.prepareSwitch",guarded(function(json)
    if not json or #json>1024 then return end
    local r=utils.parse_json(json)
    if not stamp(r) then return end
    if type(r.subDelay)=="number" then
        rollbackSubDelay=nil
        switchSubDelay=roundDelay(r.subDelay)
    elseif r.subDelay=="restore" then
        if rollbackSubDelay~=nil then switchSubDelay=rollbackSubDelay end
        rollbackSubDelay=nil
    else
        if rollbackSubDelay==nil then
            rollbackSubDelay=switchSubDelay~=nil and switchSubDelay or roundDelay(props["sub-delay"] or 0)
        end
        switchSubDelay=nil
    end
end))
mp.register_script_message("mediary.subtitlesReady",guarded(function(json)
    if not json or #json>1024 then return end
    local r=utils.parse_json(json)
    if not stamp(r) then return end
    local sid=mp.get_property_native and mp.get_property_native("sid")
    local id=tonumber(sid)
    if id then
        if props.sid~=id or pendingSubDelay~=nil then syncSid(id) end
        commitPendingSubDelay()
    else
        props.sid=false
        pendingSubDelay=nil
        awaitingSubCommit=false
        props["sub-delay"]=0
        mp.set_property_number("sub-delay",0)
    end
end))
mp.register_script_message("mediary.snapshot",guarded(function(json)
    if not json or #json>1500000 then return end
    local value=utils.parse_json(json)
    if not stamp(value) or type(value.selection)~="table" or type(value.episodes)~="table" or
        type(value.editions)~="table" or type(value.tracks)~="table" then return end
    local nextEpKey=episodeKey(value.selection)
    local epChanged=prevEpisodeKey~=nil and nextEpKey~=prevEpisodeKey
    local changed=not scene or value.trackRev~=scene.trackRev
    local recovered=scene and scene.recovery and not value.recovery
    local showRecovery=value.recovery and (changed or not scene.recovery)
    scene=value
    prevEpisodeKey=nextEpKey
    indexEpisodes()
    if not active then activate() end
    if epChanged then
        if not startResetDone then
            switchSubDelay,rollbackSubDelay,pendingSubDelay,offsets=nil,nil,nil,{}
            props["sub-delay"]=0
            mp.set_property_number("sub-delay",0)
        end
        switchSubDelay,rollbackSubDelay=nil,nil
        startResetDone=false
    elseif changed then
        switchSubDelay,rollbackSubDelay=nil,nil
        startResetDone=false
    end
    if changed then
        menu,confirmation,drag,press,hover,notice=nil,nil,nil,nil,nil,nil
        -- A real EOF or URL refresh can supersede an in-flight choice. Never
        -- pin the HUD waiting for a result from that earlier revision.
        completedRequests={}
        for id in pairs(pendingById) do completedRequests[id]=true end
        pendingById={}
        pending=nil
        wake()
    else invalidate() end
    if showRecovery then menu=nil; setMenu("recovery",true)
    elseif recovered and menu and menu.name=="recovery" then menu=nil; wake() end
end))
mp.register_script_message("mediary.result",guarded(function(json)
    if not scene or not json or #json>1024 then return end
    local r=utils.parse_json(json)
    if not stamp(r) or r.trackRev~=scene.trackRev then return end
    if art and r.requestId==art.request and r.artwork then
        art.available={}
        for _,id in ipairs(r.artwork) do art.available[id]=true end
        invalidate()
        return
    end
    if not pendingById[r.requestId] and completedRequests[r.requestId] and r.code=="restored" then
        completedRequests[r.requestId]=nil
        setNotice("切换失败，已恢复原版")
        return
    end
    local req=pendingById[r.requestId]
    if not req then return end
    if r.state=="pending" then wake(); return end
    if r.state=="failed" and r.code=="busy" then
        pendingById[r.requestId]=nil
        if pending and pending.requestId==r.requestId then pending=latestPending() end
        if not pending then switchSubDelay=nil end
        setNotice("请稍后再试")
        wake()
        return
    end
    if not pending or r.requestId~=pending.requestId then
        pendingById[r.requestId]=nil
        return
    end
    local id=req.id
    pendingById={}
    pending=nil
    if r.state=="needs_choice" then
        confirmation={id=id,position=r.position or 0,duration=r.duration}
        menu=nil
        setMenu("confirm",true)
    elseif r.state=="applied" or r.state=="stale" then
        switchSubDelay,rollbackSubDelay=nil,nil
        menu,confirmation=nil,nil
    elseif r.state=="failed" then
        switchSubDelay,rollbackSubDelay=nil,nil
        setNotice(r.code=="restored" and "切换失败，已恢复原版" or "暂时无法打开，已保留原版")
    end
    wake()
end))
mp.register_event("shutdown",function()
    if baseSub then mp.set_property_number("sub-pos",baseSub) end
    if baseSubMarginR then mp.set_property_number("sub-margin-x",baseSubMarginR) end
end)
ready()
