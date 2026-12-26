'use strict';
/**
 * 相册 · 混合自然语言与多模态检索引擎（完全离线，主进程运行）
 *
 * 解决传统「纯关键词 / 裸 CLIP 盲覆盖」的五大痛点：
 *  1. 自然语言长难句解析（如「2022年某个黄昏在海边散步的人」）：
 *     - 拆解为硬结构约束（年份/年月/日期/季节/节日/地点/人物/媒体类型/收藏）
 *     - 软辅助信号（EXIF 拍摄时段：黄昏/清晨/夜晚；人脸年龄/性别/人数；AI 场景同义词）
 *     - 纯净画面语义残余 + 多概念拆分（黄昏 × 海边 × 散步的人），用 Chinese-CLIP 批量编码并做软-AND 融合
 *  2. 地点离线逆地理编码索引（如「甘孜」「四川」「福田」「川西」）：
 *     - 自动基于 geo.js 将全库 GPS 照片映射为 省/地级市/简称/区县，并联动文件夹/文件名/标签
 *  3. 人物智能匹配（如「人物2」匹配「人物 2」与多脸合影 aiPeople）：
 *     - 忽略空格/标点/前导零差异，支持「人物2和人物3」多人物交集，绝不被 CLIP 覆盖
 *  4. 场景同义词 + 人脸年龄/性别/人数联动（如「小孩」→ 场景 儿童/婴儿/亲子 + 人脸 age≤12 + CLIP）：
 *     - 即使部分照片尚未做场景向量化，也能借助人脸属性与元数据召回，并在统计中清晰提示未向量化数量
 *  5. Chinese-CLIP 统计校准与噪声截断（全库均值/标准差 z-score + 原始余弦底线 + Top 相对落差）：
 *     - 彻底杜绝旧版「score > 0 强塞 300 张无关照片」的现象，无匹配时干净返回 0 张。
 */
const geo = require('./geo');
const { SCENE_DEFS, LEGACY_LABEL_RENAME } = require('./scene-labels');
const DISTRICT_ANCHORS = require('./district-anchors.json');

/* ========================= 1. 静态词典与同义词 ========================= */

// 全部 140 个标准场景标签
const ALL_SCENE_LABELS = new Set(SCENE_DEFS.map(d => d[0]));

// 场景同义词/口语词 → 标准 v5 场景标签（按需可多对多）
const SCENE_SYNONYMS = {
  // 人物与年龄/群体
  '小孩': ['儿童', '婴儿', '亲子'],
  '小孩子': ['儿童', '婴儿', '亲子'],
  '孩子': ['儿童', '婴儿', '亲子'],
  '小朋友': ['儿童', '亲子'],
  '幼童': ['儿童', '婴儿'],
  '童年': ['儿童', '亲子'],
  '萌娃': ['儿童', '婴儿', '亲子'],
  '小男孩': ['儿童', '亲子'],
  '小女孩': ['儿童', '亲子'],
  '宝宝': ['婴儿', '儿童', '亲子'],
  '婴儿': ['婴儿', '亲子'],
  '新生儿': ['婴儿'],
  '娃': ['儿童', '婴儿', '亲子'],
  '带娃': ['亲子', '儿童'],
  '合照': ['合影', '家庭', '聚会'],
  '大合照': ['合影', '聚会'],
  '集体照': ['合影'],
  '团体照': ['合影'],
  '团建': ['聚会', '合影'],
  '派对': ['聚会', '生日'],
  '聚餐': ['聚会', '美食', '中餐'],
  '一家人': ['家庭', '亲子', '合影'],
  '家人': ['家庭', '合影'],
  '肖像': ['人像'],
  '写真': ['人像'],
  '人物': ['人像', '合影', '自拍'],
  '结婚': ['婚礼'],
  '婚纱': ['婚礼'],
  '婚纱照': ['婚礼'],
  '庆生': ['生日', '蛋糕'],
  '过生日': ['生日', '蛋糕'],

  // 水域与海滨
  '海': ['海边', '沙滩', '海岸线', '岛屿'],
  '大海': ['海边', '沙滩', '海岸线', '岛屿'],
  '海滩': ['沙滩', '海边'],
  '海滨': ['海边', '沙滩', '海岸线'],
  '海岸': ['海岸线', '海边', '沙滩'],
  '海景': ['海边', '海岸线', '岛屿'],
  '看海': ['海边', '沙滩'],
  '海岛': ['岛屿', '海边'],
  '小岛': ['岛屿'],
  '湖': ['湖泊', '水库'],
  '湖面': ['湖泊'],
  '湖畔': ['湖泊'],
  '江': ['河流'],
  '江边': ['河流'],
  '河': ['河流', '溪流'],
  '河边': ['河流', '溪流'],
  '小溪': ['溪流'],
  '溪水': ['溪流'],

  // 山川自然
  '山': ['山川', '雪山', '登山', '峡谷'],
  '大山': ['山川', '雪山'],
  '群山': ['山川', '云海'],
  '爬山': ['登山', '山川'],
  '徒步': ['登山'],
  '户外': ['登山', '露营', '草原'],
  '雪': ['雪景', '雪山', '冰川', '滑雪'],
  '下雪': ['雪景'],
  '积雪': ['雪景', '雪山'],
  '大草原': ['草原'],
  '草甸': ['草原', '草地'],
  '牧场': ['草原', '牛羊'],
  '沙丘': ['沙漠'],
  '戈壁': ['沙漠'],
  '悬崖': ['峡谷', '岩石'],
  '山洞': ['溶洞'],
  '钟乳石': ['溶洞'],

  // 植物与花卉
  '花': ['花卉', '樱花', '油菜花', '荷花', '向日葵'],
  '鲜花': ['花卉'],
  '花海': ['花卉', '油菜花', '向日葵', '樱花'],
  '赏花': ['花卉', '樱花', '油菜花', '荷花'],
  '花朵': ['花卉'],
  '莲花': ['荷花'],
  '枫叶': ['红叶'],
  '秋叶': ['红叶', '银杏'],
  '树': ['森林', '树叶', '公园'],
  '树林': ['森林', '竹林'],
  '林海': ['森林', '竹林'],
  '竹子': ['竹林'],
  '草坪': ['草地', '公园'],
  '农田': ['田野', '梯田'],
  '稻田': ['田野', '梯田'],
  '盆栽': ['植物'],
  '绿植': ['植物'],

  // 天空气象与时段
  '黄昏': ['霞光'],
  '傍晚': ['霞光'],
  '日落': ['霞光'],
  '落日': ['霞光'],
  '夕阳': ['霞光'],
  '晚霞': ['霞光'],
  '日出': ['霞光'],
  '朝霞': ['霞光'],
  '火烧云': ['霞光'],
  '蓝天': ['云彩'],
  '白云': ['云彩'],
  '天空': ['云彩', '霞光'],
  '云': ['云彩', '云海'],
  '云朵': ['云彩'],
  '银河': ['星空'],
  '星星': ['星空'],
  '星轨': ['星空'],
  '圆月': ['月亮'],
  '明月': ['月亮'],
  '焰火': ['烟花'],
  '礼花': ['烟花'],
  '下雨': ['雨景'],
  '雨天': ['雨景'],
  '雨中': ['雨景'],

  // 城市建筑与人文
  '夜晚': ['夜景', '夜市', '星空'],
  '晚上': ['夜景', '夜市'],
  '夜色': ['夜景'],
  '灯光': ['夜景', '夜市'],
  '灯会': ['夜市', '夜景'],
  '花灯': ['夜市'],
  '城市': ['天际线', '高楼', '街道', '广场', '夜景'],
  '都市': ['天际线', '高楼', '街道'],
  '摩天大楼': ['高楼', '天际线'],
  '大楼': ['高楼'],
  '街景': ['街道'],
  '街拍': ['街道'],
  '马路': ['街道'],
  '古城': ['古镇', '城墙', '古建'],
  '老街': ['古镇', '街道'],
  '古建筑': ['古建', '亭台', '寺庙'],
  '凉亭': ['亭台'],
  '庙': ['寺庙'],
  '寺': ['寺庙'],
  '古刹': ['寺庙'],
  '佛像': ['寺庙', '雕塑'],
  '宝塔': ['高塔'],
  '塔': ['高塔'],
  '桥': ['桥梁'],
  '大桥': ['桥梁'],
  '塑像': ['雕塑'],
  '石碑': ['纪念碑'],
  '村子': ['乡村'],
  '村庄': ['乡村'],
  '农村': ['乡村', '田野'],
  '游乐场': ['游乐园', '摩天轮'],
  '迪士尼': ['游乐园'],
  '过山车': ['游乐园'],
  '风力发电': ['风车'],
  '展览': ['博物馆', '画作'],
  '文物': ['博物馆'],

  // 动物
  '猫': ['猫咪'],
  '小猫': ['猫咪'],
  '喵': ['猫咪'],
  '狗': ['狗狗'],
  '小狗': ['狗狗'],
  '汪': ['狗狗'],
  '宠物': ['猫咪', '狗狗'],
  '大熊猫': ['熊猫'],
  '国宝': ['熊猫'],
  '鸟': ['飞鸟'],
  '小鸟': ['飞鸟'],
  '海鸥': ['飞鸟'],
  '马': ['马匹'],
  '骑马': ['马匹'],
  '牛': ['牛羊'],
  '羊': ['牛羊'],
  '蝴蝶': ['昆虫'],
  '蜜蜂': ['昆虫'],
  '蜻蜓': ['昆虫'],
  '动物园': ['动物', '熊猫'],
  '鱼': ['鱼类'],
  '水族馆': ['鱼类'],
  '海洋馆': ['鱼类'],

  // 美食饮品
  '吃': ['美食', '中餐', '西餐', '日料', '火锅', '烧烤', '面食', '小吃'],
  '吃的': ['美食', '中餐', '小吃'],
  '吃饭': ['美食', '中餐', '餐厅'],
  '菜': ['美食', '中餐'],
  '大餐': ['美食', '海鲜', '西餐', '中餐'],
  '面': ['面食'],
  '面条': ['面食'],
  '拉面': ['面食'],
  '饺子': ['面食'],
  '牛排': ['西餐'],
  '披萨': ['西餐'],
  '汉堡': ['西餐'],
  '寿司': ['日料'],
  '刺身': ['日料'],
  '烤肉': ['烧烤'],
  '烤串': ['烧烤'],
  '撸串': ['烧烤'],
  '螃蟹': ['海鲜'],
  '大虾': ['海鲜'],
  '早饭': ['早餐'],
  '早点': ['早餐'],
  '下午茶': ['甜点', '咖啡', '茶饮'],
  '面包': ['甜点', '早餐'],
  '甜品': ['甜点', '蛋糕'],
  '拿铁': ['咖啡'],
  '奶茶': ['茶饮'],
  '喝茶': ['茶饮'],
  '茶': ['茶饮'],
  '喝酒': ['酒水'],
  '红酒': ['酒水'],
  '啤酒': ['酒水'],
  '酒': ['酒水'],

  // 室内办公与物品
  '家': ['客厅', '卧室', '厨房', '家庭'],
  '家里': ['客厅', '卧室', '厨房', '家庭'],
  '房间': ['室内', '卧室', '客厅', '酒店'],
  '沙发': ['客厅'],
  '宾馆': ['酒店'],
  '民宿': ['酒店', '卧室'],
  '饭店': ['餐厅'],
  '餐馆': ['餐厅'],
  '逛街': ['商场', '街道'],
  '购物': ['商场', '超市'],
  '电影院': ['影院'],
  '看电影': ['影院'],
  '办公': ['办公室', '电脑'],
  '工位': ['办公室', '书桌'],
  '开会': ['会议室'],
  '学习': ['书桌', '图书馆', '教室'],
  '书': ['图书馆', '书店', '文档'],
  '看书': ['图书馆', '书店'],
  '学校': ['校园', '教室'],
  '大学': ['校园'],
  '高中': ['校园'],
  '操场': ['运动', '校园'],
  '画': ['画作'],
  '油画': ['画作'],
  '书法': ['画作'],
  '玩偶': ['玩具'],
  '手办': ['玩具'],
  '乐高': ['玩具'],
  '公仔': ['玩具'],
  '文件': ['文档'],
  '合同': ['文档'],
  '笔记': ['文档'],
  '身份证': ['证件'],
  '护照': ['证件'],
  '截屏': ['截图'],
  '屏幕截图': ['截图'],

  // 运动户外演出
  '跑步': ['运动'],
  '马拉松': ['运动'],
  '健身': ['运动'],
  '校运会': ['运动'],
  '运动会': ['运动'],
  '打球': ['运动'],
  '游泳': ['泳池'],
  '游泳池': ['泳池'],
  '演唱会': ['演出'],
  '音乐会': ['演出'],
  '舞台': ['演出'],
  '表演': ['演出'],
  '吉他': ['乐器'],
  '钢琴': ['乐器'],
  '帐篷': ['露营'],
  '野餐': ['露营', '草地'],

  // 交通
  '车': ['汽车', '高速'],
  '开车': ['汽车', '高速'],
  '自驾': ['汽车', '高速'],
  '轿车': ['汽车'],
  '摩托车': ['摩托'],
  '机车': ['摩托'],
  '单车': ['自行车'],
  '骑车': ['自行车'],
  '骑行': ['自行车', '摩托'],
  '高速公路': ['高速'],
  '高铁': ['火车', '车站'],
  '动车': ['火车'],
  '列车': ['火车'],
  '地铁': ['车站'],
  '地铁站': ['车站'],
  '火车站': ['车站'],
  '航班': ['飞机', '机场'],
  '客机': ['飞机'],
  '航站楼': ['机场'],
  '坐飞机': ['飞机', '机场'],
  '船': ['船舶'],
  '游船': ['船舶'],
  '轮船': ['船舶'],
  '帆船': ['船舶'],
  '游艇': ['船舶']
};

// 概念视觉增强词（用于多概念拆分后送入 CLIP，让短词更有视觉辨识度）
const CONCEPT_VISUAL_BOOST = {
  '黄昏': '黄昏夕阳晚霞',
  '傍晚': '傍晚夕阳晚霞',
  '日落': '日落夕阳晚霞',
  '夕阳': '夕阳晚霞落日',
  '晚霞': '晚霞火烧云夕阳',
  '日出': '日出朝霞金色太阳',
  '清晨': '清晨早晨阳光',
  '夜晚': '夜晚夜景灯光',
  '晚上': '夜晚夜景灯光',
  '海边': '海边大海沙滩',
  '沙滩': '海边沙滩海浪',
  '散步': '户外散步漫步的行人',
  '小孩': '可爱的小孩儿童小朋友',
  '儿童': '可爱的小孩儿童小朋友',
  '孩子': '可爱的小孩儿童小朋友',
  '婴儿': '幼小的婴儿宝宝',
  '宝宝': '幼小的婴儿宝宝',
  '老人': '慈祥的老人长辈',
  '雪山': '白雪皑皑的雪山',
  '猫': '可爱的宠物猫咪',
  '狗': '可爱的宠物狗狗'
};

// 容易与普通日常词汇冲突的城市简称：仅在整句精确等于该词、带「在/去/到/游」介词或带行政后缀时才按城市解析
const AMBIGUOUS_CITY_SHORTS = new Set([
  '东方', '和平', '白银', '和田', '大同', '开封', '天门', '双河', '日照',
  '红河', '白山', '黑河', '山南', '海东', '海西', '海北', '黄南', '阿里',
  '来宾', '安康', '保山', '丽水', '天水', '云浮', '朝阳', '随州', '新余',
  '吉安', '乐山', '海口', '北海', '玉林', '仙桃', '天水', '大庆', '长春'
]);

// 常见区域别名 → 对应的省/市集合
const REGION_ALIASES = {
  '川西': { cities: ['甘孜藏族自治州', '阿坝藏族羌族自治州', '雅安市', '凉山彝族自治州'], label: '川西' },
  '甘南': { cities: ['甘南藏族自治州'], label: '甘南' },
  '滇西北': { cities: ['丽江市', '迪庆藏族自治州', '大理白族自治州', '怒江傈僳族自治州'], label: '滇西北' },
  '香格里拉': { cities: ['迪庆藏族自治州'], label: '香格里拉' },
  '九寨沟': { cities: ['阿坝藏族羌族自治州'], label: '九寨沟' },
  '稻城': { cities: ['甘孜藏族自治州'], label: '稻城(甘孜)' },
  '亚丁': { cities: ['甘孜藏族自治州'], label: '亚丁(甘孜)' },
  '色达': { cities: ['甘孜藏族自治州'], label: '色达(甘孜)' },
  '理塘': { cities: ['甘孜藏族自治州'], label: '理塘(甘孜)' },
  '康定': { cities: ['甘孜藏族自治州'], label: '康定(甘孜)' },
  '新都桥': { cities: ['甘孜藏族自治州'], label: '新都桥(甘孜)' },
  '四姑娘山': { cities: ['阿坝藏族羌族自治州'], label: '四姑娘山(阿坝)' },
  '阳朔': { cities: ['桂林市'], label: '阳朔(桂林)' },
  '凤凰古城': { cities: ['湘西土家族苗族自治州'], label: '凤凰(湘西)' },
  '鼓浪屿': { cities: ['厦门市'], label: '鼓浪屿(厦门)' },
  '大湾区': { cities: ['广州市', '深圳市', '珠海市', '佛山市', '惠州市', '东莞市', '中山市', '江门市', '肇庆市', '香港', '澳门'], label: '大湾区' },
  '珠三角': { cities: ['广州市', '深圳市', '珠海市', '佛山市', '惠州市', '东莞市', '中山市', '江门市', '肇庆市'], label: '珠三角' },
  '江南': { provinces: ['浙江', '江苏', '上海'], label: '江南' },
  '东北': { provinces: ['辽宁', '吉林', '黑龙江'], label: '东北' },
  '西北': { provinces: ['陕西', '甘肃', '青海', '宁夏', '新疆'], label: '西北' },
  '西南': { provinces: ['四川', '重庆', '贵州', '云南', '西藏'], label: '西南' }
};

// 拍摄时段定义（软时间加权 + 可关联场景提示）
const TIME_OF_DAY_RULES = [
  { key: 'dawn', label: '清晨', words: ['清晨', '早晨', '早上', '早起', '晨光', '日出', '朝霞', '一大早'], startH: 4.5, endH: 9.0, peakStart: 5.5, peakEnd: 8.0, scenes: ['霞光'] },
  { key: 'morning', label: '上午', words: ['上午'], startH: 8.0, endH: 12.0, peakStart: 9.0, peakEnd: 11.5, scenes: [] },
  { key: 'noon', label: '中午', words: ['中午', '正午', '午间'], startH: 11.0, endH: 14.0, peakStart: 11.5, peakEnd: 13.5, scenes: [] },
  { key: 'afternoon', label: '下午', words: ['下午', '午后'], startH: 13.0, endH: 17.5, peakStart: 14.0, peakEnd: 17.0, scenes: [] },
  { key: 'dusk', label: '黄昏', words: ['黄昏', '傍晚', '日落', '落日', '夕阳', '晚霞', '薄暮', '余晖'], startH: 16.0, endH: 20.5, peakStart: 17.0, peakEnd: 19.5, scenes: ['霞光'] },
  { key: 'night', label: '夜晚', words: ['夜晚', '晚上', '夜里', '夜间', '夜色', '深夜', '半夜', '凌晨', '夜景', '星空'], startH: 19.0, endH: 5.0, peakStart: 20.0, peakEnd: 4.0, scenes: ['夜景', '星空', '夜市'] }
];

// 人脸属性规则（基于 genderage.onnx + det）
const DEMOGRAPHIC_RULES = [
  { key: 'infant', label: '婴儿', words: ['婴儿', '宝宝', '新生儿', '满月', '百天'], ageMax: 4, scenes: ['婴儿', '儿童', '亲子'] },
  { key: 'child', label: '小孩/儿童', words: ['小孩子', '小朋友', '小男孩', '小女孩', '小孩', '儿童', '孩子', '幼童', '萌娃', '童年', '娃'], ageMax: 12, scenes: ['儿童', '婴儿', '亲子'] },
  { key: 'elder', label: '老人', words: ['老年人', '老人', '老爷爷', '老奶奶', '爷爷', '奶奶', '外公', '外婆', '长辈'], ageMin: 55, scenes: [] },
  { key: 'male', label: '男性', words: ['小男孩', '男生', '男人', '男性', '男子', '小伙子', '小伙', '帅哥'], gender: '男', scenes: [] },
  { key: 'female', label: '女性', words: ['小女孩', '女生', '女人', '女性', '女子', '美女', '姑娘', '小姐姐', '女孩'], gender: '女', scenes: [] },
  { key: 'group', label: '多人合影', words: ['大合照', '集体照', '团体照', '多人', '合影', '合照', '聚会', '团建'], minFaces: 3, scenes: ['合影', '聚会', '家庭'] },
  { key: 'couple', label: '双人', words: ['两个人', '双人', '两人', '情侣', '夫妻'], faceRange: [2, 2], scenes: [] },
  { key: 'solo', label: '单人', words: ['一个人', '单人', '独照', '自拍'], faceRange: [1, 1], scenes: ['人像', '自拍'] }
];

// 中文数字映射（月/年/数）
const CN_NUM = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10, '十一': 11, '十二': 12 };

/* ========================= 2. 行政区划词表构建 ========================= */

function stripAdminSuffix(name) {
  return String(name || '')
    .replace(/(?:壮族|回族|维吾尔|藏族|苗族|彝族|土家族|布依族|侗族|瑶族|白族|哈尼族|傣族|黎族|傈僳族|畲族|拉祜族|水族|东乡族|纳西族|景颇族|柯尔克孜族|土族|达斡尔族|仫佬族|羌族|布朗族|撒拉族|毛南族|仡佬族|锡伯族|阿昌族|普米族|塔吉克族|怒族|乌孜别克族|俄罗斯族|鄂温克族|德昂族|保安族|裕固族|京族|塔塔尔族|独龙族|鄂伦春族|赫哲族|门巴族|珞巴族|基诺族|蒙古族|哈萨克族|朝鲜族|满族)+自治(?:州|县|区|旗)$/u, '')
    .replace(/(?:特别行政区|自治区|自治州|自治县|地区|林区|新区|市|省|县|区|盟|旗)$/u, '');
}

const PLACE_LEXICON = (() => {
  // alias -> { kind: 'province'|'city'|'district'|'region', canonical, province, city, district, cities, provinces, label, ambiguous }
  const map = new Map();
  const add = (alias, info) => {
    const a = String(alias || '').trim();
    if (!a || a.length < 2) return;
    if (!map.has(a)) map.set(a, info);
  };

  // 1) 省份与直辖市
  const provSet = new Set();
  for (const c of geo.CITIES) {
    if (c.p) provSet.add(c.p);
  }
  for (const p of provSet) {
    add(p, { kind: 'province', province: p, label: p, ambiguous: false });
    if (!['北京', '天津', '上海', '重庆', '香港', '澳门', '内蒙古', '广西', '西藏', '宁夏', '新疆'].includes(p)) {
      add(p + '省', { kind: 'province', province: p, label: p, ambiguous: false });
    }
    if (['内蒙古', '广西', '西藏', '宁夏', '新疆'].includes(p)) {
      add(p + '自治区', { kind: 'province', province: p, label: p, ambiguous: false });
    }
  }

  // 2) 地级市 / 自治州
  for (const c of geo.CITIES) {
    add(c.n, { kind: 'city', city: c.n, province: c.p, label: c.n, ambiguous: false });
    const short = stripAdminSuffix(c.n);
    if (short && short.length >= 2 && short !== c.n) {
      // 若与省份同名（如 吉林市 vs 吉林省、海南州 vs 海南省），保留省份优先
      if (!provSet.has(short)) {
        add(short, {
          kind: 'city', city: c.n, province: c.p, label: short,
          ambiguous: AMBIGUOUS_CITY_SHORTS.has(short)
        });
      }
      // 例如「甘孜州」「阿坝州」「凉山州」「大理州」「恩施州」「延边州」
      if (c.n.includes('自治州')) {
        add(short + '州', { kind: 'city', city: c.n, province: c.p, label: short, ambiguous: false });
      }
    }
  }

  // 3) 区县锚点
  for (const d of DISTRICT_ANCHORS) {
    if (!d.d) continue;
    add(d.d, { kind: 'district', district: d.d, city: d.n, province: d.p, label: d.d, ambiguous: AMBIGUOUS_CITY_SHORTS.has(d.d) });
    const sd = stripAdminSuffix(d.d);
    if (sd && sd.length >= 2 && sd !== d.d && !map.has(sd)) {
      add(sd, {
        kind: 'district', district: d.d, city: d.n, province: d.p, label: sd,
        ambiguous: AMBIGUOUS_CITY_SHORTS.has(sd) || ['和平', '朝阳', '光明', '白云', '海珠', '花都', '金湾', '三水', '高明', '东城', '西城', '通州', '大兴', '长宁', '青浦', '江北', '武昌', '汉口', '鼓楼', '高新'].includes(sd)
      });
    }
  }

  // 4) 区域/知名景区别名（川西、九寨沟、稻城、香格里拉等）
  for (const [alias, def] of Object.entries(REGION_ALIASES)) {
    add(alias, { kind: 'region', ...def, ambiguous: false });
  }

  // 按长度降序排列，支持最长优先匹配
  const sortedKeys = Array.from(map.keys()).sort((a, b) => b.length - a.length);
  return { map, sortedKeys };
})();

/* ========================= 3. 文本规范化工具 ========================= */

function toHalfWidth(str) {
  return String(str || '').replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0)).replace(/\u3000/g, ' ');
}

function normPersonKey(str) {
  return toHalfWidth(str)
    .toLowerCase()
    .replace(/[\s\-_·•.,，。'"`()（）[\]【】]+/g, '')
    .replace(/^人物0+(\d+)$/, '人物$1');
}

function canonicalScene(label) {
  return LEGACY_LABEL_RENAME[label] || label;
}

function parseCnMonth(str) {
  if (/^\d{1,2}$/.test(str)) {
    const n = parseInt(str, 10);
    return (n >= 1 && n <= 12) ? n : null;
  }
  if (CN_NUM[str] >= 1 && CN_NUM[str] <= 12) return CN_NUM[str];
  return null;
}

function hourInRange(h, startH, endH) {
  if (startH <= endH) return h >= startH && h <= endH;
  return h >= startH || h <= endH; // 跨午夜，如 19:00 ~ 05:00
}

/* ========================= 4. 自然语言查询解析器 ========================= */

function parseQuery(rawQuery, ctx = {}) {
  const original = String(rawQuery || '').trim();
  const normalized = toHalfWidth(original).trim();
  const lower = normalized.toLowerCase();
  const now = ctx.now || new Date();
  const curYear = now.getFullYear();
  const curMonth = now.getMonth() + 1;

  // 工作副本：逐步剔除已结构化消费的片段，剩余部分作为画面视觉语义查询
  let rem = normalized;

  const chips = [];         // 前端展示的「已理解」标签
  const time = {
    years: null,            // Set<number> | null
    yearRange: null,        // [minY, maxY] | null
    months: null,           // Set<number> | null (1..12)
    day: null,              // number | null (1..31)
    weekendOnly: false,
    dateRange: null,        // [startMs, endMs] | null（用于精确节日/最近N天/月）
    timeOfDay: []           // TIME_OF_DAY_RULES entries（软加权，不硬排除）
  };
  const people = [];        // [{ id, name, raw }]
  const places = [];        // [{ kind, city, province, district, cities, provinces, label, raw }]
  const mediaFilter = {
    type: null,             // 'video' | 'raw' | null
    favorite: false,
    kinds: []               // ['panorama', 'screenshot', 'live']
  };
  const demographics = [];  // DEMOGRAPHIC_RULES entries
  const sceneTargets = new Set(); // 标准场景标签
  const sceneBoostWords = new Set(); // 命中的场景关键词（用于展示与概念拆分）
  let hasPersonHint = false; // 泛指「有人/散步的人/行人/背影」等，仅作软加权
  let peopleAndMode = false; // 是否要求多个选中人物同时同框（「人物2和人物3」）

  const addYear = y => {
    if (!time.years) time.years = new Set();
    time.years.add(y);
  };
  const addMonths = arr => {
    if (!time.months) time.months = new Set();
    for (const m of arr) time.months.add(m);
  };

  /* ---- 4.1 时间解析 ---- */
  // 完整日期：2022年8月15日 / 2022-08-15 / 2022.8.15 / 2022/8/15
  rem = rem.replace(/(?:^|(?<!\d))((?:19|20)\d{2})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*[日号]?(?!\d)/g, (m, y, mo, d) => {
    const yn = +y, mn = +mo, dn = +d;
    if (mn >= 1 && mn <= 12 && dn >= 1 && dn <= 31) {
      addYear(yn); addMonths([mn]); time.day = dn;
      chips.push({ type: 'time', label: `${yn}年${mn}月${dn}日` });
      return ' ';
    }
    return m;
  });

  // 年月：2022年8月 / 2022-08 / 2022.8 / 2022年八月
  rem = rem.replace(/(?:^|(?<!\d))((?:19|20)\d{2})\s*[年\-/.]\s*(1[0-2]|0?[1-9]|十[一二]?|[一二三四五六七八九])\s*月?/g, (m, y, mo) => {
    const yn = +y, mn = parseCnMonth(mo);
    if (mn) {
      addYear(yn); addMonths([mn]);
      chips.push({ type: 'time', label: `${yn}年${mn}月` });
      return ' ';
    }
    return m;
  });

  // 年份区间：2020到2023年 / 2020-2023 / 2020至2023年
  rem = rem.replace(/(?:^|(?<!\d))((?:19|20)\d{2})\s*年?\s*(?:到|至|-|~|—)\s*((?:19|20)\d{2})\s*年?(?!\d)/g, (m, y1, y2) => {
    const a = Math.min(+y1, +y2), b = Math.max(+y1, +y2);
    time.yearRange = [a, b];
    chips.push({ type: 'time', label: `${a}–${b}年` });
    return ' ';
  });

  // 独立年份：2022年 / 2022（避开 IMG_20221206 这类长数字串）
  rem = rem.replace(/(?:^|(?<![a-zA-Z0-9_]))((?:199\d|20[0-3]\d))\s*年?(?![0-9])/g, (m, y) => {
    const yn = +y;
    addYear(yn);
    chips.push({ type: 'time', label: `${yn}年` });
    return ' ';
  });

  // 相对年份 / 最近N年/月
  const relYearRules = [
    [/大前年/g, curYear - 3, '大前年'],
    [/前年/g, curYear - 2, '前年'],
    [/去年/g, curYear - 1, '去年'],
    [/今年/g, curYear, '今年']
  ];
  for (const [re, y, lbl] of relYearRules) {
    if (re.test(rem)) {
      addYear(y);
      chips.push({ type: 'time', label: `${lbl}(${y})` });
      rem = rem.replace(re, ' ');
    }
  }
  rem = rem.replace(/(?:最近|近)\s*([1-9一二两三四五六七八九十])\s*年/g, (m, nStr) => {
    const n = /^\d+$/.test(nStr) ? +nStr : (CN_NUM[nStr] || 1);
    time.yearRange = [curYear - n + 1, curYear];
    chips.push({ type: 'time', label: `近${n}年` });
    return ' ';
  });
  rem = rem.replace(/(?:最近|近)\s*(\d{1,2}|[一二两三四五六七八九十])\s*个?月/g, (m, nStr) => {
    const n = /^\d+$/.test(nStr) ? +nStr : (CN_NUM[nStr] || 1);
    const start = new Date(now.getTime() - n * 31 * 86400000).getTime();
    time.dateRange = [start, now.getTime() + 86400000];
    chips.push({ type: 'time', label: `近${n}个月` });
    return ' ';
  });
  if (/上个月/.test(rem)) {
    const pm = curMonth === 1 ? 12 : curMonth - 1;
    const py = curMonth === 1 ? curYear - 1 : curYear;
    addYear(py); addMonths([pm]);
    chips.push({ type: 'time', label: `上个月(${py}年${pm}月)` });
    rem = rem.replace(/上个月/g, ' ');
  }
  if (/这个月|本月/.test(rem)) {
    addYear(curYear); addMonths([curMonth]);
    chips.push({ type: 'time', label: `本月(${curYear}年${curMonth}月)` });
    rem = rem.replace(/这个月|本月/g, ' ');
  }

  // 独立月份：8月 / 八月份（避免误吃「五月天」）
  rem = rem.replace(/(?:^|(?<!\d))(1[0-2]|0?[1-9]|十[一二]?|[一二三四五六七八九])\s*月份?(?!天)/g, (m, mo) => {
    const mn = parseCnMonth(mo);
    if (mn) {
      addMonths([mn]);
      chips.push({ type: 'time', label: `${mn}月` });
      return ' ';
    }
    return m;
  });

  // 季节与寒暑假
  const seasonRules = [
    [/春天|春季|春日/g, [3, 4, 5], '春季'],
    [/夏天|夏季|夏日|盛夏/g, [6, 7, 8], '夏季'],
    [/暑假/g, [7, 8], '暑假'],
    [/秋天|秋季|秋日|深秋|金秋/g, [9, 10, 11], '秋季'],
    [/冬天|冬季|冬日|隆冬/g, [12, 1, 2], '冬季'],
    [/寒假/g, [1, 2], '寒假']
  ];
  for (const [re, mos, lbl] of seasonRules) {
    if (re.test(rem)) {
      addMonths(mos);
      chips.push({ type: 'time', label: lbl });
      // 保留季节语义在 visual（如「冬天/秋天」有雪景/红叶视觉特征），但去掉重复时间感
      if (lbl === '暑假' || lbl === '寒假') rem = rem.replace(re, ' ');
    }
  }

  // 常见节日
  const holidayRules = [
    [/春节|过年|除夕|大年初/g, [1, 2], '春节'],
    [/国庆节?|十一假期/g, [10], '国庆'],
    [/五一|劳动节/g, [5], '五一'],
    [/中秋节?/g, [9, 10], '中秋'],
    [/清明节?/g, [4], '清明'],
    [/端午节?/g, [5, 6], '端午'],
    [/元旦/g, [1], '元旦'],
    [/圣诞节?/g, [12], '圣诞']
  ];
  for (const [re, mos, lbl] of holidayRules) {
    if (re.test(rem)) {
      addMonths(mos);
      chips.push({ type: 'time', label: lbl });
      // 保留节日词用于 folder/filename 匹配和视觉联想
    }
  }

  if (/周末|双休日/.test(rem)) {
    time.weekendOnly = true;
    chips.push({ type: 'time', label: '周末' });
    rem = rem.replace(/周末|双休日/g, ' ');
  }

  // 拍摄时段（黄昏/清晨/夜晚等）：记录软时间加权，同时**保留在 rem 中给 CLIP 识别画面光线氛围**！
  for (const rule of TIME_OF_DAY_RULES) {
    const hit = rule.words.find(w => rem.includes(w));
    if (hit) {
      time.timeOfDay.push(rule);
      chips.push({ type: 'tod', label: rule.label });
      for (const sc of rule.scenes) sceneTargets.add(sc);
      sceneBoostWords.add(hit);
    }
  }

  /* ---- 4.2 人物名称解析（精确归一化，支持「人物2」↔「人物 2」） ---- */
  const allPeople = Array.isArray(ctx.people) ? ctx.people : [];
  if (allPeople.length) {
    // 按归一化长度降序排列，避免「人物1」抢先吃掉「人物12」
    const sortedPeople = allPeople
      .filter(p => p && p.name && String(p.name).trim())
      .map(p => ({ p, norm: normPersonKey(p.name), rawName: String(p.name).trim() }))
      .filter(x => x.norm.length >= 2)
      .sort((a, b) => b.norm.length - a.norm.length);

    // 构建允许中间可选空格与前导零的正则
    const matchedIds = new Set();
    for (const { p, norm, rawName } of sortedPeople) {
      if (matchedIds.has(p.id)) continue;
      // 「人物 2」→ 匹配 人物2 / 人物 2 / 人物02 / 人物 02（且后面不能紧跟数字！）
      let re;
      const mAi = /^人物(\d+)$/.exec(norm);
      if (mAi) {
        const num = mAi[1];
        re = new RegExp(`人物\\s*0*${num}(?!\\d)`, 'i');
      } else {
        const escName = toHalfWidth(rawName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*');
        re = new RegExp(escName + (/^\d+$/.test(rawName.slice(-1)) ? '(?!\\d)' : ''), 'i');
      }
      const match = re.exec(rem);
      if (match) {
        matchedIds.add(p.id);
        people.push({ id: p.id, name: p.name, raw: match[0] });
        chips.push({ type: 'person', label: p.name });
        // 检查是否由「和/与/跟」连接多个人物
        const before = rem.slice(Math.max(0, match.index - 2), match.index);
        if (people.length >= 2 && /[和与跟同、&+]/.test(before)) peopleAndMode = true;
        rem = rem.slice(0, match.index) + ' ' + rem.slice(match.index + match[0].length);
      }
    }
  }

  /* ---- 4.3 地点解析（省 / 地级市 / 简称 / 区县 / 区域别名） ---- */
  const activePlaces = ctx.activePlaces || new Set(); // 图库实际存在照片的地点简称集合
  const addedPlaceKeys = new Set();
  for (const key of PLACE_LEXICON.sortedKeys) {
    if (!rem.includes(key)) continue;
    const info = PLACE_LEXICON.map.get(key);
    const idx = rem.indexOf(key);
    if (idx < 0) continue;

    // 歧义地名保护
    if (info.ambiguous) {
      const wholeIsKey = rem.trim() === key;
      const prevChar = idx > 0 ? rem[idx - 1] : '';
      const nextChar = rem[idx + key.length] || '';
      const hasGeoCue = /[在去到从游飞回住]/.test(prevChar) || /[市省州县区镇村]/.test(nextChar);
      const isLibraryCity = wholeIsKey && activePlaces.has(key);
      if (!hasGeoCue && !isLibraryCity) continue;
    }

    // 避免「海边」「海南」之类的子串误伤，或被已命中的更长地名包含
    const pKey = `${info.kind}:${info.city || info.province || info.label}`;
    if (addedPlaceKeys.has(pKey)) continue;
    addedPlaceKeys.add(pKey);
    places.push({ ...info, raw: key });
    chips.push({ type: 'place', label: info.label });

    // 从视觉残余中移除地名（与前置「在/去/到」），避免干扰 CLIP
    // 若用户只搜了歧义视觉词如「日照」，则保留其用于语义补充
    if (!(info.ambiguous && rem.trim() === key)) {
      const escKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      rem = rem.replace(new RegExp(`(?:在|去|到|从|游)?${escKey}`, 'g'), ' ');
    }
  }

  /* ---- 4.4 媒体类型与收藏属性 ---- */
  if (/(?:^|[\s的])(视频|录像|短片|vlog|mov|mp4)(?:$|[\s的])/i.test(rem) || /^(视频|录像|短片)$/.test(rem.trim())) {
    mediaFilter.type = 'video';
    chips.push({ type: 'attr', label: '视频' });
    rem = rem.replace(/视频|录像|短片/g, ' ');
  }
  if (/我的收藏|已收藏|收藏的?|星标/.test(rem)) {
    mediaFilter.favorite = true;
    chips.push({ type: 'attr', label: '收藏' });
    rem = rem.replace(/我的收藏|已收藏|收藏的?|星标/g, ' ');
  }
  if (/360\s*(?:°|度|照片|全景)?|球形全景|全景球/i.test(rem)) {
    mediaFilter.kinds.push('360');
    chips.push({ type: 'attr', label: '360° 照片' });
    rem = rem.replace(/360\s*(?:°|度|照片|全景)?|球形全景|全景球/ig, ' ');
  }
  if (/全景图?|panorama|pano/i.test(rem)) {
    mediaFilter.kinds.push('panorama');
    chips.push({ type: 'attr', label: '全景' });
    rem = rem.replace(/全景图?|panorama|pano/ig, ' ');
  }
  if (/\bhdr(?:10\+?)?\b|杜比视界|dolby\s*vision/i.test(rem)) {
    mediaFilter.kinds.push('hdr');
    chips.push({ type: 'attr', label: 'HDR 视频' });
    rem = rem.replace(/\bhdr(?:10\+?)?\b|杜比视界|dolby\s*vision/ig, ' ');
  }
  if (/慢动作|升格视频?|slow[-\s]?mo(?:tion)?/i.test(rem)) {
    mediaFilter.kinds.push('slowmo');
    chips.push({ type: 'attr', label: '慢动作' });
    rem = rem.replace(/慢动作|升格视频?|slow[-\s]?mo(?:tion)?/ig, ' ');
  }
  if (/屏幕录制|录屏|screen\s*record(?:ing|er)?/i.test(rem)) {
    mediaFilter.kinds.push('screenrec');
    chips.push({ type: 'attr', label: '屏幕录制' });
    rem = rem.replace(/屏幕录制|录屏|screen\s*record(?:ing|er)?/ig, ' ');
  }
  if (/动图|表情包|\bgif\b/i.test(rem)) {
    mediaFilter.kinds.push('gif');
    chips.push({ type: 'attr', label: '动图' });
    rem = rem.replace(/动图|表情包|\bgif\b/ig, ' ');
  }
  if (/截图|截屏|屏幕快照|screenshot/i.test(rem)) {
    mediaFilter.kinds.push('screenshot');
    sceneTargets.add('截图');
    chips.push({ type: 'scene', label: '截图' });
  }
  if (/实况照片?|动态照片|live\s*photo|live图/i.test(rem)) {
    mediaFilter.kinds.push('live');
    chips.push({ type: 'attr', label: '动态照片' });
    rem = rem.replace(/实况照片?|动态照片|live\s*photo|live图/ig, ' ');
  }
  if (/高像素|高分辨率|4000万像素/i.test(rem)) {
    mediaFilter.kinds.push('highres');
    chips.push({ type: 'attr', label: '高像素' });
    rem = rem.replace(/高像素|高分辨率|4000万像素/ig, ' ');
  }
  if (/(?:^|\s)raw(?:$|\s)|原片/i.test(rem)) {
    mediaFilter.type = 'raw';
    chips.push({ type: 'attr', label: 'RAW' });
    rem = rem.replace(/\braw\b|原片/ig, ' ');
  }

  /* ---- 4.5 人脸年龄/性别/人数语义 ---- */
  const demoSeen = new Set();
  for (const rule of DEMOGRAPHIC_RULES) {
    const hit = rule.words.find(w => rem.includes(w));
    if (hit && !demoSeen.has(rule.key)) {
      demoSeen.add(rule.key);
      demographics.push({ ...rule, hit });
      for (const sc of rule.scenes) sceneTargets.add(sc);
      sceneBoostWords.add(hit);
    }
  }
  // 泛指人物（如「散步的人」「看海的人」「背影」「行人」「路人」「有人」）：仅作软加权，不硬排除无正脸背影图！
  if (/(?:的人|行人|路人|游客|背影|人影|有人|人像|人物|牵手|拥抱|散步|奔跑|微笑)/.test(rem) || demographics.length > 0) {
    hasPersonHint = true;
  }

  /* ---- 4.6 场景标签与同义词匹配 ---- */
  // 直接命中 140 个标准场景标签
  for (const label of ALL_SCENE_LABELS) {
    if (rem.includes(label)) {
      sceneTargets.add(label);
      sceneBoostWords.add(label);
    }
  }
  // 同义词按长度降序匹配，避免单字抢先
  const synKeys = Object.keys(SCENE_SYNONYMS).sort((a, b) => b.length - a.length);
  for (const kw of synKeys) {
    if (kw.length < 2) {
      // 单字同义词（猫/狗/海/山/花/雪/鸟/鱼/船/桥/塔/树/云/马/牛/羊/茶/酒/书/画/娃/车/吃/菜/家/面/湖/江/河/庙/寺）
      // 仅在独立成词或紧邻常见搭配时触发，防止「上海」「海鲜」「山药」「花生」误触发
      if (rem.trim() === kw) {
        for (const sc of SCENE_SYNONYMS[kw]) sceneTargets.add(sc);
        sceneBoostWords.add(kw);
      }
      continue;
    }
    if (rem.includes(kw)) {
      for (const sc of SCENE_SYNONYMS[kw]) sceneTargets.add(sc);
      sceneBoostWords.add(kw);
    }
  }

  /* ---- 4.7 清理语法虚词，得到纯净画面语义查询 + 多概念拆分 ---- */
  const cleanVisual = rem
    .replace(/^(?:找一下|帮我找|搜索|查找|看看|显示|列出)+/, '')
    .replace(/(?:拍的|拍摄的|照的|录的)?(?:照片|图片|相片|画面|镜头)$/g, '')
    .replace(/(?:某个|某天|某次|某日|某年|一张|几张|一些|那些|这个|那个|所有|全部|里的|里面的|中的|拍的|拍摄的)/g, ' ')
    .replace(/^[在的了着有和与跟到去从、，,。.？?！!\s]+/, '')
    .replace(/[在的了着有和与跟、，,。.？?！!\s]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  // 如果去掉纯结构词后只剩无意义单字介词，视为空视觉残余
  const STOP_ONLY = new Set(['在', '的', '了', '着', '有', '和', '与', '跟', '去', '到', '从', '里', '中', '上', '下', '拍', '图', '片']);
  const visualQuery = (cleanVisual && !STOP_ONLY.has(cleanVisual)) ? cleanVisual : '';

  // 多概念拆分：把「黄昏在海边散步的人」拆成 ['黄昏夕阳晚霞', '海边大海沙滩', '散步的人']
  const visualConcepts = visualQuery ? decomposeVisualConcepts(visualQuery, sceneBoostWords) : [];

  // 若画面有明确场景/语义，补上「画面」chip，让用户一眼看懂系统如何理解他的自然语言
  if (visualQuery) {
    if (sceneTargets.size > 0 && visualQuery.length <= 4 && (ALL_SCENE_LABELS.has(visualQuery) || SCENE_SYNONYMS[visualQuery])) {
      chips.push({ type: 'scene', label: visualQuery });
    } else {
      chips.push({ type: 'visual', label: visualQuery });
    }
  }

  // 检测是否像纯文件名/设备号（IMG_20221206、DSC0123、vivo、iPhone 等）
  const looksLikeCodeOrDevice = /^[a-z0-9_\-\.\s]{2,}$/i.test(original) && !/^(cat|dog|sea|beach|sunset|snow|food|car|flower|mountain|night|baby|kid|child|doggy|kitty|city|sky|tree|park|bird|train|plane)$/i.test(original);

  const hasHardConstraints = !!(
    time.years || time.yearRange || time.months || time.day || time.weekendOnly || time.dateRange ||
    people.length > 0 || places.length > 0 || mediaFilter.type || mediaFilter.favorite || mediaFilter.kinds.length > 0
  );

  // 判断是否需要调用 Chinese-CLIP 语义检索
  const needsSemantic = Boolean(visualQuery) && !looksLikeCodeOrDevice;

  // 提取用于文本元数据检索的词元（文件夹/文件名/相机/标签/相册）
  const textTokens = extractTextTokens(original, visualQuery, places, people, sceneTargets);

  return {
    original,
    lower,
    time,
    people,
    peopleAndMode,
    places,
    mediaFilter,
    demographics,
    sceneTargets: Array.from(sceneTargets),
    hasPersonHint,
    visualQuery,
    visualConcepts,
    looksLikeCodeOrDevice,
    hasHardConstraints,
    needsSemantic,
    textTokens,
    chips
  };
}

/**
 * 将中文自然语言画面描述拆分为 1~4 个独立视觉子概念（供多概念软-AND 融合）。
 * 例如：「黄昏在海边散步的人」→ ['黄昏夕阳晚霞', '海边大海沙滩', '散步的人']
 *      「雪山下的蓝色湖泊」→ ['雪山', '蓝色湖泊']
 */
function decomposeVisualConcepts(visualQuery, knownHits) {
  const q = String(visualQuery || '').trim();
  if (!q || q.length <= 3) return [];

  const facets = [];
  const addFacet = raw => {
    const t = String(raw || '').replace(/^[在的了着有和与跟到去从里中上下旁、，,\s]+/, '').replace(/[在的了着有和与跟里中、，,\s]+$/, '').trim();
    if (!t || t.length < 2) return;
    if (t === q) return;
    const boosted = CONCEPT_VISUAL_BOOST[t] || t;
    if (!facets.includes(boosted) && !facets.includes(t)) facets.push(boosted);
  };

  // 1) 按空间/连接分隔词切分（在/里/中/下/上/旁/和/与/跟/空格/逗号）
  const roughParts = q.split(/(?:在|里面|里的|里的|中的|底下|下面|上面|旁边|边上|和|与|跟|[，,、\s]+)/).map(s => s.trim()).filter(Boolean);

  // 2) 对每个较长片段（如「海边散步的人」），再按已知场景词/时段词做前缀切分
  const splitAnchors = Array.from(new Set([
    ...Array.from(knownHits || []),
    '黄昏', '傍晚', '日落', '夕阳', '晚霞', '日出', '清晨', '夜晚', '晚上',
    '海边', '沙滩', '海滩', '大海', '雪山', '山顶', '山间', '森林', '公园', '草原',
    '湖边', '湖泊', '河边', '溪边', '街头', '街道', '夜景', '古镇', '校园', '室内', '餐厅', '咖啡馆', '花海'
  ])).filter(w => w.length >= 2).sort((a, b) => b.length - a.length);

  for (const part of roughParts) {
    let cur = part;
    let extracted = false;
    for (const anchor of splitAnchors) {
      if (cur.length > anchor.length + 1 && cur.startsWith(anchor)) {
        addFacet(anchor);
        cur = cur.slice(anchor.length);
        extracted = true;
        break;
      }
      if (cur.length > anchor.length + 1 && cur.endsWith(anchor)) {
        const prefix = cur.slice(0, cur.length - anchor.length);
        addFacet(prefix);
        addFacet(anchor);
        cur = '';
        extracted = true;
        break;
      }
    }
    if (cur && cur.length >= 2) {
      // 保留「散步的人」「穿红衣服的女孩」这类完整修饰短语，不把「散步的人」碎成无意义单字
      addFacet(cur);
    } else if (!extracted) {
      addFacet(part);
    }
  }

  // 只有拆出 2 个及以上有效子概念才启用多概念融合（上限 4 个，保证低延迟）
  return facets.length >= 2 ? facets.slice(0, 4) : [];
}

function extractTextTokens(original, visualQuery, places, people, sceneTargets) {
  const toks = new Set();
  const add = s => { const v = String(s || '').trim().toLowerCase(); if (v.length >= 2) toks.add(v); };
  add(original);
  for (const part of toHalfWidth(original).split(/[\s,，、；;]+/)) add(part);
  if (visualQuery) {
    add(visualQuery);
    for (const part of visualQuery.split(/(?:在|的|和|与|跟|\s+)/)) add(part);
  }
  for (const pl of places) { add(pl.raw); add(pl.label); }
  for (const pe of people) { add(pe.name); }
  for (const sc of sceneTargets) add(sc);
  return Array.from(toks);
}

/* ========================= 5. 缓存索引（地理 + 人脸属性 + 文本向量 LRU） ========================= */

class SearchEngine {
  constructor() {
    this._geoCache = null;       // Map<mediaId, { province, city, cityShort, district, districtShort }>
    this._geoSig = '';
    this._activePlaces = new Set(); // 图库实际存在照片的省/市简称
    this._txtVecCache = new Map(); // prompt -> Float32Array(1024)，LRU 上限 256
    this._corpusStats = null;    // 向量库大小签名
  }

  invalidateGeo() {
    this._geoCache = null;
    this._geoSig = '';
    this._activePlaces = new Set();
  }

  _ensureGeoIndex(mediaList) {
    // 签名基于有 GPS 坐标的媒体数 + 首尾样本，轻量判断是否需重建
    let locCount = 0, sigAcc = 0;
    for (let i = 0; i < mediaList.length; i++) {
      const m = mediaList[i];
      if (m.location && typeof m.location.lat === 'number' && typeof m.location.lon === 'number') {
        locCount++;
        if ((locCount & 31) === 1) sigAcc += Math.round((m.location.lat + m.location.lon) * 100);
      }
    }
    const sig = `${mediaList.length}:${locCount}:${sigAcc}`;
    if (this._geoCache && this._geoSig === sig) return this._geoCache;

    const map = new Map();
    const activePlaces = new Set();
    for (let i = 0; i < mediaList.length; i++) {
      const m = mediaList[i];
      if (!m.location || !geo.isValidLocation(m.location)) continue;
      const c = geo.nearestCity(m.location.lat, m.location.lon);
      if (!c) continue;
      const cityShort = stripAdminSuffix(c.n);
      let district = '', districtShort = '';
      // 顺带匹配 25km 内区县锚点（支持「福田」「天河」「西湖」「大鹏」等区级搜索）
      let bestD = 25;
      for (let j = 0; j < DISTRICT_ANCHORS.length; j++) {
        const a = DISTRICT_ANCHORS[j];
        if (a.n !== c.n) continue;
        const d = geo.haversine(m.location.lat, m.location.lon, a.lat, a.lon);
        if (d < bestD) { bestD = d; district = a.d; districtShort = stripAdminSuffix(a.d); }
      }
      map.set(m.id, {
        province: c.p,
        city: c.n,
        cityShort,
        district,
        districtShort
      });
      if (c.p) activePlaces.add(c.p);
      if (c.n) activePlaces.add(c.n);
      if (cityShort) activePlaces.add(cityShort);
      if (district) activePlaces.add(district);
      if (districtShort) activePlaces.add(districtShort);
    }

    this._geoCache = map;
    this._geoSig = sig;
    this._activePlaces = activePlaces;
    return map;
  }

  async _encodeTextsCached(texts, encodeBatchFn) {
    const uniq = [...new Set(texts.filter(Boolean))];
    const missing = uniq.filter(t => !this._txtVecCache.has(t));
    if (missing.length && typeof encodeBatchFn === 'function') {
      const vecs = await encodeBatchFn(missing);
      if (Array.isArray(vecs)) {
        for (let i = 0; i < missing.length; i++) {
          const v = vecs[i];
          if (v && v.length) {
            const f32 = v instanceof Float32Array ? v : Float32Array.from(v);
            this._txtVecCache.set(missing[i], f32);
            if (this._txtVecCache.size > 256) {
              const firstKey = this._txtVecCache.keys().next().value;
              this._txtVecCache.delete(firstKey);
            }
          }
        }
      }
    }
    const out = new Map();
    for (const t of uniq) {
      const v = this._txtVecCache.get(t);
      if (v) out.set(t, v);
    }
    return out;
  }

  /** 将多条文本向量等权平均并 L2 归一化。 */
  _averageVecs(vecs) {
    const valid = vecs.filter(v => v && v.length);
    if (!valid.length) return null;
    if (valid.length === 1) return valid[0];
    const dim = valid[0].length;
    const sum = new Float64Array(dim);
    for (const v of valid) {
      for (let k = 0; k < dim; k++) sum[k] += v[k];
    }
    let norm = 0;
    for (let k = 0; k < dim; k++) norm += sum[k] * sum[k];
    norm = Math.sqrt(norm) || 1;
    const out = new Float32Array(dim);
    for (let k = 0; k < dim; k++) out[k] = sum[k] / norm;
    return out;
  }

  /**
   * 在整个 VectorStore 上计算某条查询向量的全库分布（mean / sd），并返回候选集内每张图的 raw 与 z-score。
   * 使用全库分布标定 z-score 的原因：即使年份筛选后仅剩 10 张图，也能准确判断哪张图真正像「黄昏海边」。
   */
  _scoreVectorQuery(vs, qVec, candidateIdSet) {
    vs.load();
    const n = vs.ids.length;
    if (!n || !qVec) return { scores: new Map(), mean: 0, sd: 1, globalMax: 0 };
    const data = vs.data;
    const dim = qVec.length;
    let sum = 0, sumSq = 0, globalMax = -Infinity;
    const scores = new Map();
    for (let i = 0; i < n; i++) {
      const off = i * dim;
      let dot = 0;
      for (let k = 0; k < dim; k++) dot += qVec[k] * data[off + k];
      sum += dot;
      sumSq += dot * dot;
      if (dot > globalMax) globalMax = dot;
      const id = vs.ids[i];
      if (!candidateIdSet || candidateIdSet.has(id)) {
        scores.set(id, dot);
      }
    }
    const mean = sum / n;
    const variance = Math.max(1e-6, sumSq / n - mean * mean);
    const sd = Math.sqrt(variance);
    return { scores, mean, sd, globalMax };
  }

  /* ========================= 6. 主检索引擎 ========================= */

  /**
   * 执行统一混合检索。
   * @param {string} rawQuery
   * @param {object} opts { store, vectorStore, encodeBatch, faceSummary, scopeIds, aiSearch, limit }
   */
  async search(rawQuery, opts = {}) {
    const t0 = Date.now();
    const store = opts.store;
    const vs = opts.vectorStore;
    const encodeBatch = opts.encodeBatch;
    let faceSummary = opts.faceSummary || null; // { [mediaId]: [count, minAge, maxAge, genderBits, ...] }
    const getFaceSummary = typeof opts.getFaceSummary === 'function' ? opts.getFaceSummary : null;
    const aiSearchEnabled = opts.aiSearch !== false;
    const limit = opts.limit || 500;

    const allMediaObj = (store && store.data && store.data.media) || {};
    const peopleArr = (store && store.data && store.data.people) || [];
    const tagsArr = (store && store.data && store.data.tags) || [];
    const albumsArr = (store && store.data && store.data.albums) || [];

    // 活跃媒体集合（未进回收站；若调用方指定了 scopeIds，则限定在该视图子集内）
    const scopeSet = Array.isArray(opts.scopeIds) ? new Set(opts.scopeIds) : null;
    const activeMedia = [];
    for (const m of Object.values(allMediaObj)) {
      if (!m || m.trashed) continue;
      if (scopeSet && !scopeSet.has(m.id)) continue;
      activeMedia.push(m);
    }

    const qTrim = String(rawQuery || '').trim();
    if (!qTrim) {
      return {
        query: '',
        ids: [],
        total: 0,
        parsed: null,
        quickEntities: { people: [], places: [], scenes: [], albums: [], tags: [] },
        stats: { scopeTotal: activeMedia.length, vectorizedInScope: 0, unvectorizedInScope: 0, usedSemantic: false, elapsedMs: 0 }
      };
    }

    // 1) 构建/复用地理索引（~25ms 首次，后续 0ms）
    const geoMap = this._ensureGeoIndex(activeMedia);

    // 2) 解析自然语言查询
    const parsed = parseQuery(qTrim, {
      people: peopleArr,
      activePlaces: this._activePlaces,
      now: opts.now
    });

    // 预构建人物 -> photoId Set、标签 id -> name、用户相册 -> photoId Set
    const personPhotoSets = new Map();
    for (const p of peopleArr) {
      const s = new Set(Array.isArray(p.photos) ? p.photos : []);
      personPhotoSets.set(p.id, s);
    }
    for (const m of activeMedia) {
      if (m.person && personPhotoSets.has(m.person)) personPhotoSets.get(m.person).add(m.id);
      if (m.aiPerson && personPhotoSets.has(m.aiPerson)) personPhotoSets.get(m.aiPerson).add(m.id);
      if (Array.isArray(m.aiPeople)) {
        for (const pid of m.aiPeople) {
          if (personPhotoSets.has(pid)) personPhotoSets.get(pid).add(m.id);
        }
      }
    }
    const tagNameById = new Map(tagsArr.map(t => [t.id, String(t.name || '').toLowerCase()]));
    const userAlbums = albumsArr.filter(a => !a.rule || a.rule.type !== 'folder');
    const albumIdsByMedia = new Map();
    for (const a of userAlbums) {
      const aName = String(a.name || '').toLowerCase();
      for (const id of (a.photos || [])) {
        let arr = albumIdsByMedia.get(id);
        if (!arr) { arr = []; albumIdsByMedia.set(id, arr); }
        arr.push(aName);
      }
    }

    // 3) 阶段一：硬结构过滤（时间 / 人物 / 地点 / 媒体类型 / 收藏）
    const matchTimeHard = m => {
      const t = parsed.time;
      if (!t.years && !t.yearRange && !t.months && !t.day && !t.weekendOnly && !t.dateRange) return true;
      if (!m.date) return false;
      const d = new Date(m.date);
      if (isNaN(d.getTime())) return false;
      const y = d.getFullYear(), mo = d.getMonth() + 1, day = d.getDate(), wd = d.getDay();
      if (t.years && !t.years.has(y)) return false;
      if (t.yearRange && (y < t.yearRange[0] || y > t.yearRange[1])) return false;
      if (t.months && !t.months.has(mo)) return false;
      if (t.day && day !== t.day) return false;
      if (t.weekendOnly && wd !== 0 && wd !== 6) return false;
      if (t.dateRange && (d.getTime() < t.dateRange[0] || d.getTime() > t.dateRange[1])) return false;
      return true;
    };

    const matchPeopleHard = m => {
      if (!parsed.people.length) return true;
      if (parsed.peopleAndMode || parsed.people.length > 1) {
        return parsed.people.every(p => {
          const s = personPhotoSets.get(p.id);
          return s && s.has(m.id);
        });
      }
      const s = personPhotoSets.get(parsed.people[0].id);
      return !!(s && s.has(m.id));
    };

    const matchPlaceHard = m => {
      if (!parsed.places.length) return true;
      const g = geoMap.get(m.id);
      const pathText = `${m.rel || ''} ${m.name || ''}`.toLowerCase();
      const tagText = (m.tags || []).map(id => tagNameById.get(id) || '').join(' ');
      const albText = (albumIdsByMedia.get(m.id) || []).join(' ');
      const metaText = `${pathText} ${tagText} ${albText}`;

      return parsed.places.every(pl => {
        // 先查 GPS 离线逆地理编码
        if (g) {
          if (pl.kind === 'province' && g.province === pl.province) return true;
          if (pl.kind === 'city' && g.city === pl.city) return true;
          if (pl.kind === 'district' && (g.district === pl.district || (g.city === pl.city && metaText.includes(pl.label.toLowerCase())))) return true;
          if (pl.kind === 'region') {
            if (pl.cities && pl.cities.includes(g.city)) return true;
            if (pl.provinces && pl.provinces.includes(g.province)) return true;
          }
        }
        // 兜底查文件夹名/文件名/标签/相册名（例如无 GPS 但文件夹叫「2022甘孜自驾」）
        const rawLow = String(pl.raw || '').toLowerCase();
        const lblLow = String(pl.label || '').toLowerCase();
        if (rawLow.length >= 2 && metaText.includes(rawLow)) return true;
        if (lblLow.length >= 2 && metaText.includes(lblLow)) return true;
        return false;
      });
    };

    const matchMediaAttrHard = m => {
      const mf = parsed.mediaFilter;
      if (mf.type === 'video' && m.type !== 'video') return false;
      if (mf.type === 'raw' && m.type !== 'raw' && !(m.kinds || []).includes('raw')) return false;
      if (mf.favorite && !m.favorite) return false;
      for (const k of mf.kinds) {
        const hasKind = (m.kinds || []).includes(k)
          || (k === 'screenshot' && (m.aiScenes || []).includes('截图'))
          || (k === 'highres' && ((Number(m.width) || 0) * (Number(m.height) || 0) >= 40000000))
          || (k === 'hdr' && !!(m.hdr && m.hdr.isHdr))
          || (k === 'slowmo' && m.type === 'video' && Number(m.fps) >= 100)
          || (k === 'gif' && m.type !== 'video' && /\.gif$/i.test(m.name || m.path || ''))
          || (k === 'live' && (!!m.liveVideoPath || (Number(m.liveVideoOffset) > 0 && Number(m.liveVideoLength) > 0)));
        if (!hasKind) return false;
      }
      return true;
    };

    const hardCandidates = [];
    for (let i = 0; i < activeMedia.length; i++) {
      const m = activeMedia[i];
      if (!matchTimeHard(m)) continue;
      if (!matchPeopleHard(m)) continue;
      if (!matchPlaceHard(m)) continue;
      if (!matchMediaAttrHard(m)) continue;
      hardCandidates.push(m);
    }

    // 统计候选范围内的向量覆盖率
    let vectorizedInScope = 0;
    const hardIdSet = new Set();
    for (const m of hardCandidates) {
      hardIdSet.add(m.id);
      if (vs && vs.has(m.id)) vectorizedInScope++;
    }
    const unvectorizedInScope = hardCandidates.length - vectorizedInScope;

    // 4) 快速直达实体（供结果页顶部展示人物/城市/场景/相册/标签快捷入口）
    const quickEntities = this._buildQuickEntities(parsed, peopleArr, tagsArr, userAlbums, geoMap, activeMedia);

    // 5) 纯结构查询短路：如「甘孜」「人物2」「2022年」「视频」「2022年在甘孜」——无视觉残余、无文本残余，直接返回精准全量结果！
    const hasVisualOrSceneOrDemo = Boolean(parsed.visualQuery) || parsed.sceneTargets.length > 0 || parsed.demographics.length > 0 || parsed.time.timeOfDay.length > 0;
    if (parsed.hasHardConstraints && !hasVisualOrSceneOrDemo) {
      const sorted = hardCandidates.slice().sort((a, b) => (b.date || '').localeCompare(a.date || ''));
      return {
        query: qTrim,
        ids: sorted.map(m => m.id),
        scores: null,
        sortMode: 'date',
        total: sorted.length,
        parsed: { chips: parsed.chips, hasHardConstraints: true, visualQuery: '', visualConcepts: [] },
        quickEntities,
        stats: {
          scopeTotal: hardCandidates.length,
          vectorizedInScope,
          unvectorizedInScope,
          usedSemantic: false,
          usedFaceMeta: false,
          elapsedMs: Date.now() - t0
        }
      };
    }

    // 6) 阶段二：多通道结构化打分（直接文本元数据 + AI 场景 + 人脸年龄/性别/人数 + EXIF 拍摄时段）
    const metaScoreMap = new Map();    // id -> direct text/folder/name/tag/album/camera score
    const sceneScoreMap = new Map();   // id -> AI scene score
    const faceScoreMap = new Map();    // id -> face demographic/count score
    const todScoreMap = new Map();     // id -> EXIF time-of-day score
    let directMetaHits = 0;
    let usedFaceMeta = false;

    const qLow = parsed.lower;
    const vLow = (parsed.visualQuery || '').toLowerCase();
    const sceneTargetSet = new Set(parsed.sceneTargets);

    // 仅当查询涉及年龄/性别/人数/人物泛指时才按需加载轻量 faceSummary（~2ms）
    if (!faceSummary && getFaceSummary && (parsed.demographics.length > 0 || parsed.hasPersonHint)) {
      try { faceSummary = getFaceSummary(); } catch (e) { faceSummary = null; }
    }

    for (let i = 0; i < hardCandidates.length; i++) {
      const m = hardCandidates[i];

      // 6a. 直接元数据（文件名、相对路径/文件夹名、相机、用户标签、用户相册）
      const relLow = String(m.rel || '').toLowerCase();
      const nameLow = String(m.name || '').toLowerCase();
      const camLow = String(m.camera || '').toLowerCase();
      const mTags = (m.tags || []).map(id => tagNameById.get(id) || '').filter(Boolean);
      const mAlbs = albumIdsByMedia.get(m.id) || [];

      let ms = 0;
      if (vLow && vLow.length >= 2) {
        if (mTags.some(t => t === vLow || t === qLow)) ms = Math.max(ms, 0.92);
        else if (mTags.some(t => t.includes(vLow))) ms = Math.max(ms, 0.78);
        if (mAlbs.some(a => a === vLow || a === qLow)) ms = Math.max(ms, 0.90);
        else if (mAlbs.some(a => a.includes(vLow))) ms = Math.max(ms, 0.75);
        if (nameLow.includes(vLow)) ms = Math.max(ms, 0.85);
        else if (relLow.includes(vLow)) ms = Math.max(ms, 0.80);
        if (camLow && camLow.includes(vLow)) ms = Math.max(ms, 0.82);
      }
      if (ms === 0 && parsed.looksLikeCodeOrDevice) {
        const hay = `${nameLow} ${relLow} ${camLow} ${mTags.join(' ')} ${mAlbs.join(' ')}`;
        if (hay.includes(qLow)) ms = 0.88;
        else {
          const parts = qLow.split(/\s+/).filter(t => t.length >= 2);
          if (parts.length > 1 && parts.every(t => hay.includes(t))) ms = 0.78;
        }
      }
      if (ms === 0 && parsed.textTokens.length > 1 && parsed.visualConcepts.length === 0) {
        const hay = `${nameLow} ${relLow} ${camLow} ${mTags.join(' ')} ${mAlbs.join(' ')}`;
        let tokHits = 0;
        for (const tok of parsed.textTokens) {
          if (tok.length >= 2 && hay.includes(tok)) tokHits++;
        }
        if (tokHits > 0) ms = Math.min(0.65, 0.28 + tokHits * 0.16);
      }
      if (ms > 0) {
        metaScoreMap.set(m.id, ms);
        if (ms >= 0.75) directMetaHits++;
      }

      // 6b. AI 场景标签匹配（支持 top1~4 权重与多场景覆盖）
      if (sceneTargetSet.size > 0 && Array.isArray(m.aiScenes) && m.aiScenes.length) {
        let scScore = 0;
        let hitCount = 0;
        for (let r = 0; r < m.aiScenes.length; r++) {
          const lbl = canonicalScene(m.aiScenes[r]);
          if (sceneTargetSet.has(lbl)) {
            hitCount++;
            // top1 权重最高，其次 top2~4
            scScore += (r === 0 ? 0.56 : r === 1 ? 0.44 : 0.36);
          }
        }
        if (hitCount > 0) {
          // 命中多个目标场景（如同时命中「霞光」+「海边」）给予显著叠加奖励
          sceneScoreMap.set(m.id, Math.min(0.95, scScore + (hitCount > 1 ? 0.14 * (hitCount - 1) : 0)));
        }
      }

      // 6c. 人脸年龄 / 性别 / 人数匹配（基于轻量 faceSummary，覆盖未向量化照片！）
      if ((parsed.demographics.length > 0 || parsed.hasPersonHint) && faceSummary) {
        // entry: [count, strongMinAge, strongMaxAge, genderBits(1=M,2=F), childStrong(0/1), infantStrong(0/1), elderStrong(0/1)]
        const fe = faceSummary[m.id];
        if (fe && fe[0] > 0) {
          const [cnt, minAge, maxAge, gBits, childStrong, infantStrong, elderStrong] = fe;
          let fs = 0;
          if (parsed.demographics.length > 0) {
            let demoMatched = 0;
            for (const dm of parsed.demographics) {
              if (dm.key === 'infant' && infantStrong) { fs += 0.58; demoMatched++; }
              else if (dm.key === 'child' && childStrong) { fs += (minAge <= 8 ? 0.54 : 0.44); demoMatched++; }
              else if (dm.key === 'elder' && elderStrong) { fs += 0.48; demoMatched++; }
              else if (dm.gender === '男' && (gBits & 1)) { fs += 0.38; demoMatched++; }
              else if (dm.gender === '女' && (gBits & 2)) { fs += 0.38; demoMatched++; }
              else if (dm.minFaces && cnt >= dm.minFaces) { fs += Math.min(0.55, 0.35 + cnt * 0.04); demoMatched++; }
              else if (dm.faceRange && cnt >= dm.faceRange[0] && cnt <= dm.faceRange[1]) { fs += 0.32; demoMatched++; }
            }
            if (demoMatched > 0) {
              usedFaceMeta = true;
              faceScoreMap.set(m.id, Math.min(0.85, fs));
            }
          } else if (parsed.hasPersonHint) {
            // 仅作轻度加权（例如「散步的人」），绝不作为硬门槛
            faceScoreMap.set(m.id, 0.10);
          }
        }
      }

      // 6d. EXIF 拍摄时段软加权（如「黄昏」→ 16:00~20:30，峰值 17:00~19:30）
      if (parsed.time.timeOfDay.length > 0 && m.date) {
        const d = new Date(m.date);
        if (!isNaN(d.getTime())) {
          const h = d.getHours() + d.getMinutes() / 60;
          let ts = 0;
          for (const rule of parsed.time.timeOfDay) {
            if (hourInRange(h, rule.peakStart, rule.peakEnd)) ts = Math.max(ts, 0.14);
            else if (hourInRange(h, rule.startH, rule.endH)) ts = Math.max(ts, 0.08);
          }
          if (ts > 0) todScoreMap.set(m.id, ts);
        }
      }
    }

    // 7) 阶段三：Chinese-CLIP 跨模态视觉语义检索（多模板 + 多概念软-AND + 统计校准）
    const clipScoreMap = new Map(); // id -> calibrated semantic score (0..1)
    let usedSemantic = false;

    // 若用户输入的是精确专有文件夹/相册/标签名（如「某公园」「某大学」），且本身不是标准场景词/精确同义词，
    // 则清空偶发子串场景误命中（如「荷花池」包含「荷花」→花卉），直接返回精准文件夹/元数据结果，避免被 CLIP 稀释
    const vqTrim = parsed.visualQuery || '';
    const isExactSceneWord = ALL_SCENE_LABELS.has(vqTrim) || Object.prototype.hasOwnProperty.call(SCENE_SYNONYMS, vqTrim);
    const isPureProprietaryMetaHit = directMetaHits >= 1
      && !isExactSceneWord
      && parsed.demographics.length === 0
      && parsed.time.timeOfDay.length === 0
      && parsed.visualConcepts.length === 0
      && vqTrim.length <= 8
      && !parsed.hasPersonHint;

    if (isPureProprietaryMetaHit) {
      sceneScoreMap.clear();
      quickEntities.scenes = [];
    }

    const shouldRunClip = aiSearchEnabled
      && parsed.needsSemantic
      && !isPureProprietaryMetaHit
      && vs && vs.count > 0
      && vectorizedInScope > 0
      && typeof encodeBatch === 'function';

    if (shouldRunClip) {
      try {
        const vq = parsed.visualQuery;
        const globalPrompts = [vq, `一张${vq}的照片`];
        if (CONCEPT_VISUAL_BOOST[vq]) globalPrompts.push(`一张${CONCEPT_VISUAL_BOOST[vq]}的照片`);

        const conceptPrompts = parsed.visualConcepts.map(c => `一张${c}的照片`);
        const allPrompts = [...globalPrompts, ...conceptPrompts];

        const vecMap = await this._encodeTextsCached(allPrompts, encodeBatch);
        const globalVec = this._averageVecs(globalPrompts.map(p => vecMap.get(p)));

        if (globalVec) {
          usedSemantic = true;
          const gRes = this._scoreVectorQuery(vs, globalVec, hardIdSet);

          // 计算多概念子向量得分
          const cResList = [];
          for (const cp of conceptPrompts) {
            const cv = vecMap.get(cp);
            if (cv) cResList.push(this._scoreVectorQuery(vs, cv, hardIdSet));
          }

          // 第一遍：融合每张候选向量图的综合原始分与 z 分，并找出最高分用于自适应落差截断
          const rawCombined = [];
          let bestCombZ = -Infinity;
          let bestRaw = -Infinity;
          for (const [id, rawG] of gRes.scores) {
            const zG = (rawG - gRes.mean) / gRes.sd;
            let combRaw = rawG;
            let combZ = zG;

            if (cResList.length >= 2) {
              let cRawSum = 0, cZSum = 0, cZMin = Infinity;
              for (const cr of cResList) {
                const r = cr.scores.get(id) ?? cr.mean;
                const z = (r - cr.mean) / cr.sd;
                cRawSum += r;
                cZSum += z;
                if (z < cZMin) cZMin = z;
              }
              const cRawAvg = cRawSum / cResList.length;
              const cZAvg = cZSum / cResList.length;
              // 软-AND 融合：同时满足所有子概念的照片获得决定性优势
              combRaw = 0.62 * rawG + 0.38 * cRawAvg;
              combZ = 0.52 * zG + 0.30 * cZAvg + 0.18 * cZMin;
            }
            if (combZ > bestCombZ) bestCombZ = combZ;
            if (combRaw > bestRaw) bestRaw = combRaw;
            rawCombined.push({ id, rawG, combRaw, combZ });
          }

          // 第二遍：严格噪声门控（绝对余弦底线 + 全库 z-score + Top 相对落差）
          // 基准标定（RX 9070 XT 实测）：
          //  - 不存在的胡编查询（「在雪山上滑雪的企鹅」）top1 raw=0.1756 < 0.185 → 全部拦截，返回 0 张！
          //  - 真实存在查询（「一张小孩的照片」0.242 / 「海边」0.249 / 「动物园」0.302）清晰保留高相关簇！
          const baseRawFloor = parsed.hasHardConstraints ? 0.175 : 0.190;
          const baseZFloor = parsed.hasHardConstraints ? 1.15 : 1.75;
          const zDropMargin = parsed.hasHardConstraints ? 2.4 : 2.1;
          const rawDropMargin = parsed.hasHardConstraints ? 0.075 : 0.065;

          const effectiveZFloor = Math.max(baseZFloor, bestCombZ - zDropMargin);
          const effectiveRawFloor = Math.max(baseRawFloor, bestRaw - rawDropMargin);

          // 若整个库最高原始分都达不到最低底线（彻底没有相关画面），且无硬约束辅助，直接判定无语义命中
          if (bestRaw >= baseRawFloor - 0.008) {
            for (const it of rawCombined) {
              const corroborated = sceneScoreMap.has(it.id) || faceScoreMap.has(it.id) || metaScoreMap.has(it.id);
              const rawMin = corroborated ? (baseRawFloor - 0.020) : effectiveRawFloor;
              const zMin = corroborated ? Math.max(0.75, baseZFloor - 0.6) : effectiveZFloor;

              if (it.combRaw >= rawMin && it.combZ >= zMin) {
                // 映射至 [0.15, 0.92] 便于与场景/人脸/元数据得分线性融合
                const zNorm = Math.max(0, Math.min(1, (it.combZ - 0.8) / 3.6));
                const rawNorm = Math.max(0, Math.min(1, (it.combRaw - 0.16) / 0.16));
                const semScore = 0.15 + 0.77 * (0.60 * zNorm + 0.40 * rawNorm);
                clipScoreMap.set(it.id, semScore);
              }
            }
          }
        }
      } catch (err) {
        console.warn('[search] CLIP 语义检索降级为结构化检索:', err && err.message || err);
      }
    }

    // 8) 阶段四：多路融合与最终排序
    const isMultiConceptNL = parsed.visualConcepts.length >= 2;
    const finalItems = [];
    for (let i = 0; i < hardCandidates.length; i++) {
      const m = hardCandidates[i];
      const id = m.id;
      const ms = metaScoreMap.get(id) || 0;
      const ss = sceneScoreMap.get(id) || 0;
      const fs = faceScoreMap.get(id) || 0;
      const ts = todScoreMap.get(id) || 0;
      const cs = clipScoreMap.get(id) || 0;
      const isVec = !!(vs && vs.has(id));

      // 对多概念自然语言长句（如「黄昏在海边散步的人」「雪山上滑雪的企鹅」）：
      // 当 CLIP 已执行时，已向量化的照片必须通过 CLIP 综合门槛（cs > 0）才入选，
      // 避免单靠某一个子场景标签（如白天海边 / 雪山）把无关照片全倒进结果！
      let hasStrongSignal;
      if (isMultiConceptNL && usedSemantic) {
        hasStrongSignal = (cs > 0) || (ms >= 0.75) || (!isVec && ss >= 0.70);
      } else {
        hasStrongSignal = (ms > 0) || (ss > 0) || (cs > 0) || (fs >= 0.25);
      }

      // 特殊兜底：当用户加了硬约束（如「2022年」）且该范围内照片几乎都尚未向量化，
      // 允许用「拍摄时段(黄昏) + 人脸存在」做降级召回，避免明明有 2022 年黄昏照片却白屏 0 结果！
      const fallbackUnvecMatch = !hasStrongSignal
        && parsed.hasHardConstraints
        && unvectorizedInScope > 0
        && !isVec
        && (ts > 0 && (!parsed.hasPersonHint || fs > 0));

      if (!hasStrongSignal && !fallbackUnvecMatch) continue;

      // 复合相关性打分：多通道印证（例如 CLIP + AI 场景 + 人脸年龄 + 时段 同时命中）自然排在最前
      let total = 0;
      if (cs > 0) total += cs * 1.00;
      if (ss > 0) total += ss * (cs > 0 ? 0.38 : 0.88);
      if (fs >= 0.25) total += fs * (cs > 0 || ss > 0 ? 0.30 : 0.76);
      else if (fs > 0) total += fs; // 轻度有人提示加权
      if (ms > 0) total += ms * (cs > 0 ? 0.45 : 1.05);
      if (ts > 0) total += ts; // EXIF 时段加权

      // 如果有硬约束且查询仅要求时段（例如「2022年黄昏」），允许纯时段命中
      finalItems.push({ id, score: total, date: m.date || '' });
    }

    // 兜底2：如果纯时段查询（如「2022年黄昏」）在已过滤池中还有时段匹配但未被上面收入
    if (finalItems.length === 0 && parsed.time.timeOfDay.length > 0 && !parsed.visualConcepts.length && todScoreMap.size > 0) {
      for (const [id, ts] of todScoreMap) {
        const m = allMediaObj[id];
        finalItems.push({ id, score: ts, date: (m && m.date) || '' });
      }
    }

    finalItems.sort((a, b) => (b.score - a.score) || b.date.localeCompare(a.date));
    const sliced = finalItems.length > limit ? finalItems.slice(0, limit) : finalItems;
    const scoreObj = {};
    for (const it of sliced) scoreObj[it.id] = Math.round(it.score * 1000) / 1000;

    return {
      query: qTrim,
      ids: sliced.map(it => it.id),
      scores: scoreObj,
      sortMode: 'relevance',
      total: finalItems.length,
      parsed: {
        chips: parsed.chips,
        hasHardConstraints: parsed.hasHardConstraints,
        visualQuery: parsed.visualQuery,
        visualConcepts: parsed.visualConcepts
      },
      quickEntities,
      stats: {
        scopeTotal: hardCandidates.length,
        vectorizedInScope,
        unvectorizedInScope,
        usedSemantic,
        usedFaceMeta,
        elapsedMs: Date.now() - t0
      }
    };
  }

  /** 构建顶部「快捷直达实体」卡片（人物、城市、AI 场景、相册、标签），全部排除已移入回收站的照片。 */
  _buildQuickEntities(parsed, peopleArr, tagsArr, userAlbums, geoMap, activeMedia) {
    const qLow = parsed.lower;
    const qNormP = normPersonKey(parsed.original);
    const out = { people: [], places: [], scenes: [], albums: [], tags: [] };
    const activeIdSet = new Set(activeMedia.map(m => m.id));
    const personActive = p => {
      const photos = (p.photos || []).filter(id => activeIdSet.has(id));
      const cover = (p.cover && activeIdSet.has(p.cover)) ? p.cover : (photos[0] || null);
      return { count: photos.length, cover };
    };

    // 1) 人物
    const pSeen = new Set();
    for (const mp of parsed.people) {
      const full = peopleArr.find(x => x.id === mp.id);
      if (full && !pSeen.has(full.id)) {
        pSeen.add(full.id);
        const st = personActive(full);
        if (st.count > 0) out.people.push({ id: full.id, name: full.name, cover: st.cover, count: st.count });
      }
    }
    if (qNormP.length >= 2) {
      for (const p of peopleArr) {
        if (pSeen.has(p.id) || p.hidden) continue;
        const pn = normPersonKey(p.name);
        if (pn && (pn === qNormP || (qNormP.length >= 2 && pn.includes(qNormP) && !/^人物\d+$/.test(qNormP)))) {
          pSeen.add(p.id);
          const st = personActive(p);
          if (st.count > 0) out.people.push({ id: p.id, name: p.name, cover: st.cover, count: st.count });
        }
        if (out.people.length >= 4) break;
      }
    }

    // 2) 城市（统计匹配到的城市分组）
    if (parsed.places.length) {
      const cityCount = new Map();
      for (const m of activeMedia) {
        const g = geoMap.get(m.id);
        if (!g) continue;
        const hit = parsed.places.some(pl =>
          (pl.kind === 'city' && g.city === pl.city) ||
          (pl.kind === 'province' && g.province === pl.province) ||
          (pl.kind === 'district' && g.city === pl.city) ||
          (pl.kind === 'region' && ((pl.cities && pl.cities.includes(g.city)) || (pl.provinces && pl.provinces.includes(g.province))))
        );
        if (!hit) continue;
        const key = `${g.province}|${g.city}`;
        let c = cityCount.get(key);
        if (!c) { c = { key, province: g.province, name: g.city, count: 0, cover: m.id }; cityCount.set(key, c); }
        c.count++;
      }
      out.places = Array.from(cityCount.values()).sort((a, b) => b.count - a.count).slice(0, 4);
    }

    // 3) AI 场景卡片
    if (parsed.sceneTargets.length) {
      const scCount = new Map();
      const targetSet = new Set(parsed.sceneTargets);
      for (const m of activeMedia) {
        for (const raw of (m.aiScenes || [])) {
          const l = canonicalScene(raw);
          if (!targetSet.has(l)) continue;
          let c = scCount.get(l);
          if (!c) { c = { label: l, count: 0, cover: m.id }; scCount.set(l, c); }
          c.count++;
        }
      }
      out.scenes = Array.from(scCount.values()).sort((a, b) => b.count - a.count).slice(0, 4);
    }

    // 4) 用户相册 & 标签
    if (qLow.length >= 1) {
      for (const a of userAlbums) {
        if (String(a.name || '').toLowerCase().includes(qLow)) {
          const cnt = (a.photos || []).filter(id => activeIdSet.has(id)).length;
          out.albums.push({ id: a.id, name: a.name, count: cnt });
          if (out.albums.length >= 3) break;
        }
      }
      for (const t of tagsArr) {
        if (String(t.name || '').toLowerCase().includes(qLow)) {
          out.tags.push({ id: t.id, name: t.name, color: t.color });
          if (out.tags.length >= 3) break;
        }
      }
    }

    return out;
  }
}

module.exports = { SearchEngine, parseQuery, decomposeVisualConcepts, normPersonKey, stripAdminSuffix };
