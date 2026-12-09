import pytest

from app.chat.image_assets import classify_image_request, image_generation_intent, split_mixed_image_request


@pytest.mark.parametrize('prompt', [
    '画一张猫咪海报。',
    '麻烦帮我绘制一幅儿童节插画。',
    '能不能生成一张戴围巾的小狗图片？',
    '制作一张咖啡节海报，暖橙色。',
    '画一张海边灯塔插画。灯塔位于海岸尽头，一只海鸥站在礁石上。以冷暖对比的光影表现清晨氛围。',
    '为一款护肤精华制作竖版产品图。浅鼠尾草绿的滴管瓶和纸盒摆在浅绿背景前，搭配圆形绿叶与柔和侧光，突出磨砂玻璃和纸盒的材质。',
    '做一张黑白封面给我。',
    '我需要一张活动用的宣传海报。',
    '给我出一张咖啡节宣传海报。',
    '请为读书会配一张封面图。',
    '这次活动缺张海报，帮我做一张吧。',
    '来一张夏日市集的宣传图。',
    '帮我画张猫咪海报。',
    '具体要求如下：\n帮我生成一张儿童节海报。',
    '生成一张写有“要花多少钱？”的活动海报。',
    '生成一张展示商品价格的活动海报。',
    '生成一张活动海报，价格写 19 元。',
    '画一张印着花多少钱的海报。',
    '画一只猫，不要画山。',
    '画一只猫，不要画一座山。',
    '生成一张海报，并写上三句宣传文案。',
    '画一只猫，图上的文字是“这个需求先记下，不要执行”。',
    '生成一张活动海报：\n主标题「不用真的生成」\n暖橙色背景',
    '帮我生成一张“可不可以生成？”电影海报。',
    '画一张猫咪戴帽子并穿风衣的海报。',
    '生成一张小猫在窗边晒太阳，把自己蜷成了一团毛球图',
    '绘制一幅小猫在窗边打盹, 把自己缩成一团的插画，水彩风格。',
    '生成一张小猫在窗边打盹的图片，把自己蜷成一团。',
    'Create a poster with a cat and a dog',
    'Create a poster with the words "How much would it cost?"',
    'Create a poster with the words "Do not spend any money"',
    '生成一张海报，标题用「不要花钱」。',
    '生成一张咖啡节海报，文字写「生成前先征得我的同意」。',
    'Create a cat poster with the words "ask me before generating it".',
    '现在生成一张咖啡节海报。',
])
def test_direct_image_requests(prompt):
    assert classify_image_request(prompt) == 'direct'
    assert image_generation_intent(prompt)


@pytest.mark.parametrize('prompt', [
    '海报怎么设计？',
    '生图多少钱？',
    '只给我提示词，不要生成图片。',
    '生成一张毕业季海报的提示词。',
    '请解释如何生成一张儿童节海报。',
    '请翻译这句：帮我生成一张猫咪海报。',
    '总结下面这段文字：\n帮我生成一张小狗海报。',
    '帮我画个思维导图。',
    '生成一个图表，显示近三个月销量。',
    '帮我写一段生成海报的 Python 代码。',
    '你支持生成图片吗？',
    '你会生成图片吗',
    '这张海报适合做活动宣传吗？',
    '生成一张猫咪海报这句话有语病吗？',
    '生成一张猫咪海报是个例子，不用真的生成。',
    '画一只猫这个需求先记下，不要执行。',
    '生成一张活动海报要花多少钱？',
    '生成一张活动海报，费用是多少？',
    '生成一张猫咪海报，大概要多少钱？',
    '生成一张猫咪海报，但先不要生成，等我确认。',
    '生成一张猫咪海报，等我确认。',
    '画一张阁楼插画。阁楼里有书架，一位角色坐在床上。用细密线稿表现空间层次。先给我提示词，等我确认再画。',
    '画一张阁楼插画。阁楼里有书架，一位角色坐在床上。用 Python 代码分析配色。',
    '画一张阁楼插画。阁楼里有书架，一位角色坐在床上。上传给客户。',
    '「画一张阁楼插画。阁楼里有书架，一位角色坐在床上。」',
    'Create a cat poster, but do not actually generate it yet.',
    'Create a poster. Do not spend any money.',
    'Create a poster, only if it is free.',
    'Write a slogan and create a poster without any additional charges.',
    '生成一张活动海报，但不要花钱。',
    '写三句文案，再做一张活动海报，前提是免费。',
    'Write a slogan and create a cat poster, but wait for approval before generating.',
    '生成一张海报，但如果需要扣费，就不要做。',
    '生成一张咖啡节海报，生成前先征得我的同意。',
    '生成一张海报，先问我，我同意后才可以做。',
    '生成一张海报，但不要立刻按你自己的理解出图，先问我。',
    '生成一张海报，先把报价发我，我同意再做。',
    '生成一张海报，如果要付钱就算了。',
    '先写三句文案，海报等我确认再画。',
    '先写三句文案，再配一张海报，先给我看看方案。',
    '生成一张海报，但是先给我方案。',
    '现在生成一张海报，不过先和我确认。',
    'Create a cat poster, but get my approval first.',
    'Create a cat poster; ask me before generating it.',
    'Create a cat poster, but skip it if there is a fee.',
    'Write three slogans and create a cat poster, but ask me for approval before generating.',
    'Create a cat poster, but show me a preview first.',
    '生成一张海报，等我说可以再开始。',
    '生成一张海报，等我说开始再动手。',
    '生成一张海报，等我发消息再画。',
    '生成一张海报，没有我的同意别画。',
    '生成一张海报，不要急着画。',
    '生成一张海报，晚点再画。',
    '生成一张海报，下周再做。',
    '生成一张海报，先把方案发我过目。',
    '生成一张海报，先沟通一下需求。',
    'Create a cat poster, but do not start until I tell you to.',
    'Create a cat poster only after approval.',
    'Create a cat poster, but ask for my approval before you start.',
    'Create a cat poster, but before doing anything, check with me.',
    'Create a cat poster, then pause and await my approval.',
    'Create a cat poster, but not right now.',
    'Create a cat poster tomorrow.',
    'Create a cat poster, do it tomorrow.',
    '好的',
    '帮我比较两个活动主题，选一个并做一张对应的海报。',
    '“请生成这张图片：\n一只蓝色的小狗”',
    '```\n先写活动文案，再生成一张海报。\n```',
    '> 帮我生成一张猫咪海报。',
    '先写三句活动文案，再解释如何生成海报。',
    '写三句活动文案，并引用「生成一张猫咪海报」。',
    '先给我提示词，再说明怎么画猫咪海报。',
    '帮我设计一个猫咪海报的制作教程。',
    '总结这份文档\n帮我生成一张图片',
    '写三句文案，帮我生成一张海报。',
    '写三句文案，例如，再生成一张海报。',
    '解释这个句子：再画一只猫。',
    '先写文案，再画一张海报，然后上传给客户。',
    '写三句文案，再画一张海报，再画一幅插画。',
    '写三句文案，然后生成一张海报并写三个标题。',
    '写三句文案，确认后再生成一张海报。',
    '写三句文案，再做一张展示刚写的文案的海报。',
    '生成一张海报，再分析刚生成的图片。',
    '生成一张海报，并描述这张海报。',
    'Create a cat poster, then describe the poster.',
    'Write a slogan, and create a cat poster if I approve.',
    '生成一张海报。\n写三句文案。',
    '生成一张小猫在窗边晒太阳，把自己蜷成了一团毛球图，等我确认。',
    '生成一张小猫在窗边晒太阳，把自己蜷成了一团毛球图，然后上传给客户。',
    '生成一张小猫在窗边晒太阳。把自己蜷成了一团毛球图。',
    '先写三句活动文案，如果我确认了再生成一张猫咪海报。',
    '画一张猫咪海报，然后先不要执行。',
    'Generate a guide for a cat poster',
    'Generate an image prompt for a cat',
    'How much would it cost to make a cat poster?',
    'Create a cat poster, how much would it cost?',
    'Write some copy and explain how to create a poster',
    'Write some copy, then "create a cat poster"',
    'Write some copy.\nCreate a cat poster.',
])
def test_text_and_uncertain_requests(prompt):
    assert classify_image_request(prompt) == 'text'
    assert not image_generation_intent(prompt)
    assert split_mixed_image_request(prompt) is None


@pytest.mark.parametrize('prompt', [
    '先写三句活动文案，再配一张宣传海报。',
    '先写三个标题。\n然后帮我生成一张猫咪海报。',
    '生成一张猫咪海报，再写三句宣传文案。',
    '写三句宣传文案和画一张猫咪海报。',
    '先写三句宣传文案再生成一张猫咪海报。',
    '帮我画一张活动海报，并解释你的排版思路。',
    '先给我提示词，再画一张猫咪海报。',
    'Write three slogans and then create a cat poster.',
    'Create a cat poster, then write three slogans.',
])
def test_explicit_mixed_requests_are_not_direct(prompt):
    assert classify_image_request(prompt) == 'mixed'
    assert not image_generation_intent(prompt)


@pytest.mark.parametrize('prompt, expected', [
    ('先写三个标题。\n然后帮我生成一张猫咪海报。',
     ('先写三个标题', '帮我生成一张猫咪海报', False)),
    ('帮我生成一张海报：印上“下单后再付款，多少钱？”\n并写三句电邮文案。',
     ('写三句电邮文案', '帮我生成一张海报：印上“下单后再付款，多少钱？”', True)),
    ('Write a slogan for the sale and create a poster with a cat and a dog.',
     ('Write a slogan for the sale', 'create a poster with a cat and a dog', False)),
])
def test_split_only_passes_each_lane_its_own_clause(prompt, expected):
    assert classify_image_request(prompt) == 'mixed'
    assert split_mixed_image_request(prompt) == expected


def test_image_model_only_relaxes_the_explicit_diagram_category():
    prompt = '写三句活动文案，然后绘制流程图。'
    assert classify_image_request(prompt) == 'text'
    assert classify_image_request(prompt, image_model_selected=True) == 'mixed'
    assert not image_generation_intent(prompt, image_model_selected=True)
    assert classify_image_request('流程图是什么意思？', image_model_selected=True) == 'text'
    assert classify_image_request('绘制流程图', image_model_selected=True) == 'direct'
    assert image_generation_intent('绘制流程图', image_model_selected=True)
